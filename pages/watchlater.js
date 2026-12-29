// ── State ────────────────────────────────────────────────────────────────────
let allVideos = [];
let nextContinuation = null;
let lastSyncTime = null;
let currentVideoId = null;

// What analysis.js needs from this page
const WLA_HOST = {
  get currentVideoId() { return currentVideoId; },
  getVideo: (videoId) => allVideos.find(v => v.videoId === videoId),
  openSettings: () => document.getElementById("settings-btn").click(),
  onDebugInfo: (videoId) => showInspectBtn(videoId),
  log: (...args) => dbg(...args),
};

// ── Debug log ─────────────────────────────────────────────────────────────────
// Ring buffer of recent events; dumped to clipboard via the debug button.
const debugLog = [];

function dbg(level, ...args) {
  const line = `[${new Date().toISOString()}] ${level}: ${args
    .map(a => (typeof a === "string" ? a : safeJson(a)))
    .join(" ")}`;
  debugLog.push(line);
  if (debugLog.length > 300) debugLog.shift();
}

function safeJson(v) {
  try { return JSON.stringify(v); } catch { return String(v); }
}

function showDebugButton() {
  const btn = document.getElementById("debug-btn");
  if (btn) btn.hidden = false;
}

// Mirror console.error/warn into the debug log; errors reveal the button
for (const level of ["error", "warn"]) {
  const orig = console[level].bind(console);
  console[level] = (...args) => {
    dbg(level.toUpperCase(), ...args);
    if (level === "error") showDebugButton();
    orig(...args);
  };
}

window.addEventListener("error", (e) => {
  dbg("ERROR", `window.onerror: ${e.message} @ ${e.filename}:${e.lineno}`);
  showDebugButton();
});
window.addEventListener("unhandledrejection", (e) => {
  dbg("ERROR", `unhandledrejection: ${e.reason?.message ?? e.reason}`);
  showDebugButton();
});

async function copyDebugInfo() {
  const manifest = browser.runtime.getManifest();
  let bgDebug;
  try {
    bgDebug = (await sendMessage({ type: "get_debug" })).debug;
  } catch (e) {
    bgDebug = `unavailable: ${e.message}`;
  }
  return [
    `YT Watch Later Triage — debug dump ${new Date().toISOString()}`,
    `Extension version: ${manifest.version}`,
    `User agent: ${navigator.userAgent}`,
    `Current video: ${currentVideoId}`,
    `Embed src: ${document.getElementById("yt-player")?.src}`,
    `Videos loaded: ${allVideos.length}, has continuation: ${!!nextContinuation}`,
    `Background state: ${safeJson(bgDebug)}`,
    ``,
    `--- Event log (${debugLog.length} entries) ---`,
    ...debugLog,
  ].join("\n");
}

// ── Player postMessage protocol ───────────────────────────────────────────────
// The embed's widget API works over postMessage without the (CSP-blocked)
// external iframe_api script. After sending "listening", the player reports
// events including onError with the exact error code.
const YT_ERROR_MEANINGS = {
  2:   "invalid video id",
  5:   "HTML5 player error",
  100: "video not found or private",
  101: "embedding disabled by video owner",
  150: "embedding disabled by video owner",
  152: "embed rejected (referrer/origin not accepted)",
  153: "missing/invalid HTTP Referer on embed request",
};

// ── Embed strategies ──────────────────────────────────────────────────────────
// YouTube rejects embeds based on host/referrer combinations that it considers
// invalid. On error 152/153 we walk this chain automatically; the first working
// strategy sticks for subsequent videos. The wla_ref param tells background.js
// which Referer to inject on the embed request.
// Ordered by known success rate: YouTube rejects its own domain as a
// referrer (error 152), while a google.com referrer is accepted.
const EMBED_STRATEGIES = [
  { host: "www.youtube.com",          ref: "https://www.google.com/" },
  { host: "www.youtube-nocookie.com", ref: "https://www.google.com/" },
  { host: "www.youtube.com",          ref: "https://www.youtube.com/" },
  { host: "www.youtube-nocookie.com", ref: "https://www.youtube.com/" },
];
let strategyIndex = 0;
let savedStrategyIndex = null;
let strategyConfirmTimer = null;

// Restore the last strategy that demonstrably played a video
async function loadSavedStrategy() {
  try {
    const { embedStrategy } = await browser.storage.local.get("embedStrategy");
    if (Number.isInteger(embedStrategy) && embedStrategy >= 0 && embedStrategy < EMBED_STRATEGIES.length) {
      strategyIndex = embedStrategy;
      savedStrategyIndex = embedStrategy;
      dbg("INFO", `Using saved embed strategy ${strategyIndex}:`, EMBED_STRATEGIES[strategyIndex]);
    }
  } catch (e) {
    dbg("WARN", `Could not read saved embed strategy: ${e.message}`);
  }
}

// Called on player ready; if no error follows within 3s, persist the strategy.
// onError cancels the timer, so only genuinely working strategies are saved.
function confirmStrategySoon() {
  clearTimeout(strategyConfirmTimer);
  if (strategyIndex === savedStrategyIndex) return;
  strategyConfirmTimer = setTimeout(() => {
    browser.storage.local.set({ embedStrategy: strategyIndex }).then(
      () => {
        savedStrategyIndex = strategyIndex;
        dbg("INFO", `Embed strategy ${strategyIndex} confirmed working — saved for future sessions`);
      },
      (e) => dbg("WARN", `Could not save embed strategy: ${e.message}`)
    );
  }, 3000);
}

function embedSrc(videoId) {
  const s = EMBED_STRATEGIES[strategyIndex];
  return `https://${s.host}/embed/${encodeURIComponent(videoId)}` +
    `?rel=0&fs=1&enablejsapi=1&wla_ref=${encodeURIComponent(s.ref)}`;
}

function seekPlayerTo(seconds) {
  const win = ytPlayerEl.contentWindow;
  if (!win) return;
  win.postMessage(JSON.stringify({ event: "command", func: "seekTo",    args: [seconds, true] }), "*");
  win.postMessage(JSON.stringify({ event: "command", func: "playVideo", args: [] }),               "*");
}

function retryEmbed() {
  if (strategyIndex >= EMBED_STRATEGIES.length - 1) return false;
  strategyIndex++;
  dbg("INFO", `Retrying with embed strategy ${strategyIndex}:`, EMBED_STRATEGIES[strategyIndex]);
  ytPlayerEl.src = embedSrc(currentVideoId);
  playerHandshake.start(currentVideoId);
  return true;
}

const playerHandshake = {
  pollTimer: null,
  timeoutTimer: null,
  gotMessage: false,
  start(videoId) {
    this.gotMessage = false;
    clearInterval(this.pollTimer);
    clearTimeout(this.timeoutTimer);
    this.pollTimer = setInterval(() => {
      try {
        ytPlayerEl.contentWindow?.postMessage(
          JSON.stringify({ event: "listening", id: "wla", channel: "widget" }),
          "*"
        );
      } catch (_) {}
    }, 300);
    this.timeoutTimer = setTimeout(() => {
      clearInterval(this.pollTimer);
      if (!this.gotMessage) {
        dbg("ERROR", `Player handshake timed out for ${videoId} — no postMessage events received from embed iframe`);
        showDebugButton();
      }
    }, 6000);
  },
  ack() {
    if (!this.gotMessage) dbg("INFO", "Player handshake established");
    this.gotMessage = true;
    clearInterval(this.pollTimer);
  },
};

window.addEventListener("message", (e) => {
  if (e.origin !== "https://www.youtube-nocookie.com" && e.origin !== "https://www.youtube.com") return;
  let data;
  try { data = JSON.parse(e.data); } catch { return; }
  playerHandshake.ack();

  if (data.event === "onError") {
    clearTimeout(strategyConfirmTimer);
    const code = data.info;
    const meaning = YT_ERROR_MEANINGS[code] ?? "unknown error code";
    dbg("ERROR", `YouTube player error ${code} (${meaning}) for video ${currentVideoId} [strategy ${strategyIndex}]`);
    showDebugButton();

    if (code === 101 || code === 150) {
      // Video-level restriction — no strategy can fix this
      showErrorBanner(`This video has embedding disabled by its owner. Use "Open" to watch it on YouTube.`);
    } else if ((code === 152 || code === 153) && retryEmbed()) {
      // Context-level rejection — silently try the next strategy
    } else {
      showErrorBanner(`YouTube player error ${code}: ${meaning}`);
    }
  } else if (data.event === "onReady") {
    dbg("INFO", `Player ready for ${currentVideoId}`);
    confirmStrategySoon();
  }
});

// ── Inspect modal (transcript + AI prompt viewer) ─────────────────────────────
const inspectModal = document.getElementById("inspect-modal");

inspectModal.addEventListener("wla-close", () => { inspectModal.open = false; });

document.getElementById("inspect-copy").addEventListener("click", () => {
  const inspectTabs = document.getElementById("inspect-tabs");
  const activeSlot  = inspectTabs?.active ?? "transcript";
  const pre = inspectModal.querySelector(`[slot="${activeSlot}"] pre`);
  navigator.clipboard.writeText(pre?.textContent ?? "").then(() => {
    const btn = document.getElementById("inspect-copy");
    const prev = btn.textContent;
    btn.textContent = "Copied!";
    setTimeout(() => { btn.textContent = prev; }, 1500);
  });
});

function showInspectBtn(videoId) {
  const menuBtn = document.getElementById("video-menu-btn");
  const inspectItem = document.getElementById("video-menu-inspect");
  if (!menuBtn || !inspectItem) return;
  menuBtn.hidden = false;
  inspectItem.onclick = () => openInspectModal(videoId);
}

async function openInspectModal(videoId) {
  const info = await getCachedDebugInfo(videoId);
  const transcriptEl = document.getElementById("inspect-transcript");
  if (info?.transcript) {
    transcriptEl.textContent = info.transcript;
    transcriptEl.className = "";
  } else {
    let reason;
    if (info?.transcriptStatus === "none") {
      reason = "No transcript available for this video.";
    } else if (info?.transcriptStatus === "offline") {
      reason = `Transcript service offline — start the harvester to enable transcripts.${info.transcriptError ? `\n\nError: ${info.transcriptError}` : ""}`;
    } else if (info?.transcriptError) {
      reason = `FETCH FAILED: ${info.transcriptError}`;
    } else {
      reason = "(video has no captions / transcript was not available)";
    }
    transcriptEl.textContent = reason;
    transcriptEl.className = "inspect-error";
  }
  document.getElementById("inspect-prompt").textContent =
    info?.prompt ?? "(prompt not cached — run analysis first)";

  const inspectTabs = document.getElementById("inspect-tabs");
  if (inspectTabs) inspectTabs.active = "transcript";

  inspectModal.open = true;
}

// ── AI settings UI ────────────────────────────────────────────────────────────
const KEY_HINTS = {
  gemini: `Get a free key at <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">aistudio.google.com</a> — no credit card needed (~250 requests/day).`,
  claude: `Get a key at <a href="https://platform.claude.com/" target="_blank" rel="noopener">platform.claude.com</a> — pay as you go (Haiku 5.5 ≈ $0.002 per video).`,
  openrouter: `Get a key at <a href="https://openrouter.ai/settings/keys" target="_blank" rel="noopener">openrouter.ai</a> — pay as you go (Mistral 5 Flash ≈ $0.001–0.003 per video). Mistral models only, served by Mistral with zero data retention.`,
};

async function initAiUi() {
  const modal          = document.getElementById("settings-modal");
  const keyInput       = document.getElementById("ai-key");
  const modelInput     = document.getElementById("ai-model");
  const harvesterInput = document.getElementById("harvester-url");
  const languageSelect = document.getElementById("output-language");
  const testResult     = document.getElementById("ai-test-result");

  // In-memory per-provider state so switching radio doesn't lose typed values
  const perProvider = {};
  for (const id of Object.keys(WLA_AI.PROVIDERS)) perProvider[id] = { apiKey: "", model: "" };
  let activeProvider = "gemini";

  function flushForm() {
    perProvider[activeProvider] = { apiKey: keyInput.value, model: modelInput.value.trim() };
  }

  function restoreForm(provider) {
    const s = perProvider[provider];
    keyInput.value   = s.apiKey;
    modelInput.value = s.model;
    updateProviderUi(provider);
  }

  function updateProviderUi(provider) {
    const { label, model, models } = WLA_AI.PROVIDERS[provider];
    document.getElementById("provider-config-label").textContent = label;
    modelInput.placeholder = model;
    modelInput.suggestions = models;
    document.getElementById("ai-key-hint").innerHTML = KEY_HINTS[provider];
  }

  async function openModal() {
    const all = await WLA_AI.getAllProviderSettings();
    for (const id of Object.keys(perProvider)) perProvider[id] = all[id];
    activeProvider = all.provider;
    document.querySelectorAll('wla-radio-card[name="ai-provider"]').forEach(card => {
      card.checked = card.value === activeProvider;
    });
    restoreForm(activeProvider);
    const { aiSettings } = await browser.storage.local.get("aiSettings");
    harvesterInput.value = aiSettings?.harvesterUrl || "";
    languageSelect.value = aiSettings?.outputLanguage ?? "";
    testResult.hidden = true;
    modal.open = true;
  }

  const closeModal = () => { modal.open = false; };

  function allSettings() {
    flushForm();
    return {
      provider: activeProvider,
      ...structuredClone(perProvider),
      harvesterUrl: harvesterInput.value.trim() || "http://localhost:47823",
      outputLanguage: languageSelect.value,
    };
  }

  document.querySelectorAll('wla-radio-card[name="ai-provider"]').forEach(card => {
    card.addEventListener("wla-change", e => {
      flushForm();
      activeProvider = e.detail.value;
      restoreForm(activeProvider);
    });
  });

  document.getElementById("settings-btn").addEventListener("click", openModal);
  modal.addEventListener("wla-close", closeModal);

  // The default harvester (localhost) is covered by the manifest. A harvester on another
  // machine is allowed per host at runtime: the browser asks the user once for exactly that
  // origin. Must be the first await in the click handler, or the browser refuses the prompt.
  async function ensureHarvesterPermission() {
    let origin;
    try { origin = new URL(allSettings().harvesterUrl).origin; }
    catch (_) { return "Service URL is not a valid URL"; }
    try {
      const granted = await browser.permissions.request({ origins: [`${origin}/*`] });
      return granted ? null : `Permission to reach ${origin} was not granted, so transcripts will not load from there`;
    } catch (err) {
      return `Could not request permission for ${origin}: ${err.message}`;
    }
  }

  document.getElementById("ai-save").addEventListener("click", async () => {
    const permissionError = await ensureHarvesterPermission();
    // Save regardless, so declining the harvester prompt never loses the API key.
    await WLA_AI.saveAllProviderSettings(allSettings());
    dbg("INFO", `AI settings saved (provider: ${activeProvider})`);
    if (permissionError) {
      testResult.hidden = false;
      testResult.className = "form-test-result err";
      testResult.textContent = `✗ ${permissionError}`;
      return;
    }
    closeModal();
    if (currentVideoId) ensureAnalysis(currentVideoId);
  });

  document.getElementById("ai-test").addEventListener("click", async () => {
    const permissionError = await ensureHarvesterPermission();
    await WLA_AI.saveAllProviderSettings(allSettings());
    testResult.hidden = false;
    testResult.className = "form-test-result";
    testResult.textContent = "Testing…";
    if (permissionError) {
      testResult.classList.add("err");
      testResult.textContent = `✗ ${permissionError}`;
      return;
    }
    try {
      await WLA_AI.test();
      testResult.classList.add("ok");
      testResult.textContent = "✓ Connection works";
    } catch (err) {
      testResult.classList.add("err");
      testResult.textContent = `✗ ${err.message}`;
      dbg("ERROR", `AI settings test failed: ${err.message}`);
    }
  });
}

// ── DOM refs ─────────────────────────────────────────────────────────────────
const loadingState  = document.getElementById("loading-state");
const errorState    = document.getElementById("error-state");
const emptyState    = document.getElementById("empty-state");
const playerView    = document.getElementById("player-view");
const refreshBtn    = document.getElementById("refresh-btn");
const videoCount    = document.getElementById("video-count");
const syncStatus    = document.getElementById("sync-status");

// Player view elements
const ytPlayerEl    = document.getElementById("yt-player");
const queueScroll   = document.getElementById("queue-scroll");
const queueCount    = document.getElementById("queue-count");
const queuePrev     = document.getElementById("queue-prev");
const queueNext     = document.getElementById("queue-next");
const btnRemoveNext = document.getElementById("btn-remove-next");
const btnKeep       = document.getElementById("btn-keep");
const btnOpenYt     = document.getElementById("btn-open-yt");
const infoTitle     = document.getElementById("info-title");
const infoChannel   = document.getElementById("info-channel");
const infoVideoDuration = document.getElementById("info-video-duration");
const infoUploaded  = document.getElementById("info-uploaded");

// ── Harvester health ping ─────────────────────────────────────────────────────
async function pingHarvester() {
  const { aiSettings } = await browser.storage.local.get("aiSettings");
  const base = (aiSettings?.harvesterUrl || "http://localhost:47823").replace(/\/$/, "");
  const el = document.getElementById("harvester-status");
  if (!el) return;
  try {
    const resp = await fetch(`${base}/health`, { signal: AbortSignal.timeout(3000) });
    if (resp.ok) {
      el.textContent = "transcripts: online";
      el.dataset.state = "online";
    } else {
      el.textContent = "transcripts: error";
      el.dataset.state = "error";
    }
  } catch (_) {
    el.textContent = "transcripts: offline";
    el.dataset.state = "offline";
  }
  el.hidden = false;
}

// ── Init ─────────────────────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", async () => {
  await loadSavedStrategy();
  initAiUi();
  openSettingsFromHash();
  window.addEventListener("hashchange", openSettingsFromHash);
  loadPlaylist();
  pingHarvester();

  refreshBtn.addEventListener("click", () => loadPlaylist());
  btnRemoveNext.addEventListener("click", handleRemoveAndNext);
  btnKeep.addEventListener("click", handleKeep);

  const scrollQueue = (dir) => {
    queueScroll.scrollBy({ left: dir * Math.max(queueScroll.clientWidth * 0.8, 200), behavior: "smooth" });
  };
  queuePrev.addEventListener("click", () => scrollQueue(-1));
  queueNext.addEventListener("click", () => scrollQueue(1));

  // Mouse wheel scrolls the queue sideways. Leave alone: trackpad/shift-wheel
  // (already horizontal), ctrl-wheel (zoom), and the ends of the list so the
  // wheel isn't swallowed when there's nothing left to scroll that way.
  queueScroll.addEventListener("wheel", (e) => {
    if (e.ctrlKey || e.shiftKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
    const max = queueScroll.scrollWidth - queueScroll.clientWidth;
    if (max <= 0) return;
    const px = e.deltaMode === 1 ? e.deltaY * 40 : e.deltaMode === 2 ? e.deltaY * queueScroll.clientWidth : e.deltaY;
    const atStart = queueScroll.scrollLeft <= 0 && px < 0;
    const atEnd = queueScroll.scrollLeft >= max - 1 && px > 0;
    if (atStart || atEnd) return;
    e.preventDefault();
    queueScroll.scrollLeft += px;
  }, { passive: false });

  const queueSection = document.getElementById("queue-section");
  const queueCollapseToggle = document.getElementById("queue-collapse-toggle");
  if (localStorage.getItem("queue-collapsed") === "true") {
    queueSection.classList.add("collapsed");
    queueCollapseToggle.setAttribute("aria-expanded", "false");
  }
  const toggleQueueCollapse = () => {
    const collapsed = queueSection.classList.toggle("collapsed");
    queueCollapseToggle.setAttribute("aria-expanded", String(!collapsed));
    localStorage.setItem("queue-collapsed", String(collapsed));
  };
  // Clicking anywhere in the bar toggles collapse, except on its own
  // interactive children (Refresh, prev/next) which handle their own clicks.
  queueCollapseToggle.addEventListener("click", (e) => {
    if (e.target.closest("wla-button, button, a")) return;
    toggleQueueCollapse();
  });
  queueCollapseToggle.addEventListener("keydown", (e) => {
    if ((e.key === "Enter" || e.key === " ") && !e.target.closest("wla-button, button, a")) {
      e.preventDefault();
      toggleQueueCollapse();
    }
  });

  // Seek the player when a wla-takeaway timestamp is clicked
  aiContent("takeaways").addEventListener("wla-seek", e => {
    seekPlayerTo(e.detail.seconds);
  });

  const debugBtn = document.getElementById("debug-btn");
  debugBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(await copyDebugInfo());
      debugBtn.textContent = "✓ Copied!";
    } catch (err) {
      debugBtn.textContent = "Copy failed";
      dbg("ERROR", `clipboard write failed: ${err.message}`);
    }
    setTimeout(() => { debugBtn.textContent = "⚠ Copy debug info"; }, 2000);
  });

  // Set up inspect tabs (wla-tabs requires tabs property set as JS object)
  const inspectTabs = document.getElementById("inspect-tabs");
  if (inspectTabs) {
    inspectTabs.tabs = [
      { id: "transcript", label: "Transcript" },
      { id: "prompt",     label: "AI Prompt"  },
    ];
  }
});

// The flyout's settings button opens this page as watchlater.html#settings
function openSettingsFromHash() {
  if (location.hash !== "#settings") return;
  history.replaceState(null, "", location.pathname);
  document.getElementById("settings-btn").click();
}

// ── Load / reload playlist ────────────────────────────────────────────────────
async function loadPlaylist() {
  allVideos = [];
  nextContinuation = null;
  currentVideoId = null;
  showState("loading");
  setRefreshing(true);

  try {
    const result = await sendMessage({ type: "fetch_wl" });
    allVideos = result.videos;
    nextContinuation = result.continuation;
    lastSyncTime = new Date();
    updateSyncStatus();
    updateCount(allVideos.length);

    if (allVideos.length === 0) {
      showState("empty");
      return;
    }

    showState("player");
    renderQueue(allVideos, false);
    updateQueueCount();
    appendLoadMoreCard();
    loadVideo(allVideos[0].videoId);
  } catch (err) {
    console.error("[WLA] loadPlaylist:", err);
    showError(err.message ?? String(err));
  } finally {
    setRefreshing(false);
  }
}

// ── Load more (continuation) ──────────────────────────────────────────────────
async function loadMore() {
  if (!nextContinuation) return;

  const btn = document.getElementById("queue-load-more-btn");
  if (btn) { btn.disabled = true; btn.textContent = "Loading…"; }

  try {
    const result = await sendMessage({ type: "fetch_wl", continuation: nextContinuation });
    allVideos = allVideos.concat(result.videos);
    nextContinuation = result.continuation;
    renderQueue(result.videos, true);
    updateCount(allVideos.length);
    updateQueueCount();
    appendLoadMoreCard();
  } catch (err) {
    console.error("[WLA] loadMore:", err);
    showErrorBanner(err.message ?? String(err));
    if (btn) { btn.disabled = false; btn.textContent = "Load more…"; }
  }
}

// ── Video navigation ──────────────────────────────────────────────────────────
function loadVideo(videoId) {
  const video = allVideos.find(v => v.videoId === videoId);
  if (!video) return;

  currentVideoId = videoId;
  const menuBtn = document.getElementById("video-menu-btn");
  if (menuBtn) { menuBtn.hidden = true; menuBtn.open = false; }

  // Load video — replacing src stops the previous video immediately.
  // enablejsapi lets us receive player events (incl. errors) via postMessage.
  ytPlayerEl.src = embedSrc(videoId);
  dbg("INFO", `Loading video ${videoId} (${ytPlayerEl.src})`);
  playerHandshake.start(videoId);

  // Info panel
  infoTitle.textContent = video.title ?? "";
  infoChannel.textContent = video.channel ?? "";
  infoVideoDuration.textContent = video.duration ?? "";
  infoUploaded.textContent = video.uploadDate ?? "";

  // Open-on-YT link
  btnOpenYt.href = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;

  // Queue active highlight
  queueScroll.querySelectorAll("wla-queue-card").forEach(card => {
    card.active = card.dataset.videoId === videoId;
  });

  // Scroll active card into view
  const active = queueScroll.querySelector("wla-queue-card[active]");
  if (active) active.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });

  updateActionButtons();

  // Kick off AI analysis (cached per video; no-op if not configured)
  ensureAnalysis(videoId);
}

function handleKeep() {
  const next = getNextVideo();
  if (next) loadVideo(next.videoId);
}

async function handleRemoveAndNext() {
  if (!currentVideoId) return;

  const video = allVideos.find(v => v.videoId === currentVideoId);
  if (!video) return;

  const nextVideo = getNextVideo(); // capture before removing

  btnRemoveNext.disabled = true;
  btnKeep.disabled = true;
  btnRemoveNext.textContent = "Removing…";

  try {
    await sendMessage({
      type: "remove_video",
      videoId: video.videoId,
      setVideoId: video.setVideoId,
      removeEndpoint: video.removeEndpoint ?? null,
    });

    // Remove from state & queue DOM
    allVideos = allVideos.filter(v => v.videoId !== currentVideoId);
    const card = queueScroll.querySelector(`wla-queue-card[data-video-id="${CSS.escape(currentVideoId)}"]`);
    if (card) card.remove();

    updateCount(allVideos.length);
    updateQueueCount();

    if (allVideos.length === 0) {
      showState("empty");
      return;
    }

    // Go to next; fall back to new last if we removed the last item
    const target = (nextVideo && allVideos.find(v => v.videoId === nextVideo.videoId))
      ? nextVideo.videoId
      : allVideos[allVideos.length - 1].videoId;

    loadVideo(target);
  } catch (err) {
    showErrorBanner(`Could not remove video: ${err.message}`);
  } finally {
    btnRemoveNext.disabled = false;
    btnRemoveNext.textContent = "Remove & Next";
    updateActionButtons();
  }
}

function getNextVideo() {
  const idx = allVideos.findIndex(v => v.videoId === currentVideoId);
  return idx === -1 ? null : (allVideos[idx + 1] ?? null);
}

async function removeVideoById(videoId) {
  const video = allVideos.find(v => v.videoId === videoId);
  if (!video) return;

  const wasActive = videoId === currentVideoId;
  const nextVideo = wasActive ? getNextVideo() : null;

  try {
    await sendMessage({
      type: "remove_video",
      videoId: video.videoId,
      setVideoId: video.setVideoId,
      removeEndpoint: video.removeEndpoint ?? null,
    });

    allVideos = allVideos.filter(v => v.videoId !== videoId);
    const card = queueScroll.querySelector(`wla-queue-card[data-video-id="${CSS.escape(videoId)}"]`);
    if (card) card.remove();

    updateCount(allVideos.length);
    updateQueueCount();

    if (allVideos.length === 0) { showState("empty"); return; }

    if (wasActive) {
      const target = (nextVideo && allVideos.find(v => v.videoId === nextVideo.videoId))
        ? nextVideo.videoId
        : allVideos[allVideos.length - 1].videoId;
      loadVideo(target);
    }
  } catch (err) {
    showErrorBanner(`Could not remove video: ${err.message}`);
  }
}

function updateActionButtons() {
  const hasNext = !!getNextVideo();
  btnKeep.disabled = !hasNext;
}

// ── Queue rendering ────────────────────────────────────────────────────────────
function renderQueue(videos, append) {
  // Remove the load-more card before appending new cards
  const existing = document.getElementById("queue-load-more-card");
  if (existing) existing.remove();

  const frag = document.createDocumentFragment();
  for (const video of videos) {
    frag.appendChild(buildQueueCard(video));
  }
  queueScroll.appendChild(frag);
}

function buildQueueCard(video) {
  const card = document.createElement("wla-queue-card");
  card.dataset.videoId = video.videoId;
  card.thumbnail = video.thumbnail ?? "";
  card.title     = video.title ?? "";
  card.channel   = video.channel ?? "";
  card.duration  = video.duration ?? "";
  card.date      = video.uploadDate ?? "";

  card.addEventListener("wla-select", () => loadVideo(video.videoId));
  card.addEventListener("wla-remove", () => removeVideoById(video.videoId));

  return card;
}

function appendLoadMoreCard() {
  const existing = document.getElementById("queue-load-more-card");
  if (existing) existing.remove();
  if (!nextContinuation) return;

  const wrap = document.createElement("div");
  wrap.id = "queue-load-more-card";
  wrap.className = "queue-load-more-card";

  const btn = document.createElement("button");
  btn.id = "queue-load-more-btn";
  btn.className = "queue-load-more-btn";
  btn.textContent = "Load more…";
  btn.addEventListener("click", loadMore);

  wrap.appendChild(btn);
  queueScroll.appendChild(wrap);
}

function updateQueueCount() {
  const n = allVideos.length;
  const suffix = nextContinuation ? "+" : "";
  queueCount.textContent = `${n}${suffix} video${n !== 1 ? "s" : ""}`;
}

// ── UI state helpers ──────────────────────────────────────────────────────────
function showState(state) {
  loadingState.hidden = true;
  errorState.hidden   = true;
  emptyState.hidden   = true;
  playerView.hidden   = true;

  if      (state === "loading") loadingState.hidden = false;
  else if (state === "error")   errorState.hidden   = false;
  else if (state === "empty")   emptyState.hidden   = false;
  else if (state === "player")  playerView.hidden   = false;
}

function showError(message) {
  console.error("[WLA] Error:", message);
  showState("error");

  const title  = document.getElementById("error-title");
  const msg    = document.getElementById("error-message");
  const link   = document.getElementById("error-link");
  const detail = document.getElementById("error-detail");

  if (message === "NOT_LOGGED_IN") {
    title.textContent = "Not logged into YouTube";
    msg.textContent   = "Please log into YouTube in this browser, then click Refresh.";
    link.hidden   = false;
    detail.hidden = true;
  } else {
    title.textContent = "Something went wrong";
    msg.textContent   = "An error occurred while loading your Watch Later list.";
    link.hidden        = true;
    detail.textContent = message;
    detail.hidden      = false;
  }
}

function updateCount(n) {
  videoCount.value  = `${n} video${n !== 1 ? "s" : ""}`;
  videoCount.hidden = false;
}

function updateSyncStatus() {
  if (!lastSyncTime) { syncStatus.textContent = ""; return; }
  syncStatus.textContent = `Synced ${formatRelativeTime(lastSyncTime)}`;
}

function setRefreshing(loading) {
  refreshBtn.disabled = loading;
  refreshBtn.textContent = loading ? "Refreshing…" : "Refresh";
}

// ── Persistent error banner ────────────────────────────────────────────────────
function showErrorBanner(message) {
  console.error("[WLA] Error banner:", message);

  const existing = document.getElementById("error-banner");
  if (existing) existing.remove();

  const banner = document.createElement("div");
  banner.id = "error-banner";

  const text = document.createElement("pre");
  text.className = "error-banner-text";
  text.textContent = message;

  const actions = document.createElement("div");
  actions.className = "error-banner-actions";

  const copyBtn = document.createElement("button");
  copyBtn.className = "error-banner-btn";
  copyBtn.textContent = "Copy";
  copyBtn.addEventListener("click", () => {
    navigator.clipboard.writeText(message).then(() => {
      copyBtn.textContent = "Copied!";
      setTimeout(() => { copyBtn.textContent = "Copy"; }, 2000);
    });
  });

  const closeBtn = document.createElement("button");
  closeBtn.className = "error-banner-btn error-banner-close";
  closeBtn.setAttribute("aria-label", "Dismiss");
  closeBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor" width="16" height="16"><path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>`;
  closeBtn.addEventListener("click", () => banner.remove());

  actions.appendChild(copyBtn);
  actions.appendChild(closeBtn);
  banner.appendChild(text);
  banner.appendChild(actions);
  document.body.appendChild(banner);
}


setInterval(updateSyncStatus, 60_000);
