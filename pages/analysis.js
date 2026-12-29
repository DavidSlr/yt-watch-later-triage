// ============================================================================
// Per-video AI analysis: fetch comments and transcript, call the AI, cache and
// render the result. Shared by the Watch Later tab (watchlater.js) and the
// flyout on YouTube video pages (flyout.js).
//
// The page needs .ai-status, .ai-content[data-section="…"], .acc-group and
// #ai-loading elements; sections it leaves out are skipped. It must also define:
//   WLA_HOST = {
//     currentVideoId,        // the video on screen; results for others aren't drawn
//     getVideo(videoId),     // { videoId, title, channel, duration, … }
//     openSettings(),        // "Set up AI…" button
//     onDebugInfo(videoId),  // transcript + prompt are stored and can be inspected
//     log(level, ...args),
//   }
// ============================================================================

// ── AI analysis ───────────────────────────────────────────────────────────────
const ANALYSIS_CACHE_MAX = 200;
let analysisInFlightFor = null;

// opts.fullTranscript: send the whole transcript instead of the first
// WLA_PROMPTS.transcriptMaxChars characters (the "Analyse full transcript" button).
async function ensureAnalysis(videoId, force = false, { fullTranscript = false } = {}) {
  if (!(await WLA_AI.isConfigured())) { setAiPanelsNoKey(); return; }

  if (!force) {
    const cached = await getCachedAnalysis(videoId);
    const { outputLanguage } = await WLA_AI.getSettings();
    if (cached && (cached.outputLanguage ?? "") === outputLanguage) {
      renderAnalysis(cached.data, undefined, cached.transcriptCut ?? null);
      setAiStatus(`Generated ${formatRelativeTime(new Date(cached.ts))}`, { refresh: videoId });
      WLA_HOST.onDebugInfo(videoId);
      return;
    }
  }

  if (analysisInFlightFor === videoId) return;
  analysisInFlightFor = videoId;
  setAiStatus("");
  setAiPanelsLoading();

  try {
    const video = WLA_HOST.getVideo(videoId);
    if (!video) throw new Error("Video no longer in list");

    // Transcript and comments are both best-effort; fetch in parallel
    let comments = [];
    let transcript = null;
    let transcriptLang = null;   // caption track language code from the harvester, e.g. "de"
    let transcriptStatus = null; // "ok" | "none" | "offline"
    let transcriptError = null;

    const { aiSettings } = await browser.storage.local.get("aiSettings");
    const harvesterUrl = aiSettings?.harvesterUrl || "http://localhost:47823";

    await Promise.allSettled([
      sendMessage({ type: "fetch_comments", videoId, limit: 30 }).then(r => {
        comments = r.comments ?? [];
        if (r.error) WLA_HOST.log("WARN", `Comments unavailable for ${videoId}: ${r.error}`);
      }).catch(e => WLA_HOST.log("WARN", `Comment fetch failed for ${videoId}: ${e.message}`)),

      (async () => {
        // Check transcript cache first — "ok" and "none" are stable, never re-fetch.
        // "ok" entries from an older track-selection version may hold a dubbed
        // track, so fetch those again.
        const cached = await getCachedTranscript(videoId);
        const stale = cached?.status === "ok" && cached.pick !== TRANSCRIPT_PICK_VERSION;
        if (cached && !stale && (cached.status === "ok" || cached.status === "none")) {
          transcript = cached.transcript;
          transcriptLang = cached.language ?? null;
          transcriptStatus = cached.status;
          WLA_HOST.log("INFO", `Transcript cache hit for ${videoId}: ${cached.status}`);
          return;
        }
        try {
          const r = await sendMessage({ type: "fetch_transcript", videoId, harvesterUrl });
          transcript = r.transcript ?? null;
          transcriptLang = r.language ?? null;
          transcriptStatus = r.status ?? (transcript ? "ok" : "offline");
          if (r.error) {
            transcriptError = r.error;
            WLA_HOST.log("WARN", `Transcript unavailable for ${videoId} (${transcriptStatus}): ${r.error}`);
          }
          await setCachedTranscript(videoId, { transcript, language: transcriptLang, status: transcriptStatus });
        } catch (e) {
          transcriptStatus = "offline";
          transcriptError = e.message;
          WLA_HOST.log("WARN", `Transcript fetch failed for ${videoId}: ${e.message}`);
        }
      })(),
    ]);
    WLA_HOST.log("INFO", `Analyzing ${videoId} — transcript: ${transcript ? `${transcript.length} chars (${transcriptStatus})` : `none (status=${transcriptStatus ?? "?"}, ${transcriptError ?? "no tracks"})`}, comments: ${comments.length}`);

    // Build and persist the prompt + transcript BEFORE calling the AI so the
    // inspect modal works even if the AI call fails.
    const { outputLanguage } = await WLA_AI.getSettings();
    const promptOpts = { maxTranscriptChars: fullTranscript ? null : WLA_PROMPTS.transcriptMaxChars, outputLanguage };
    const cap = WLA_PROMPTS.capTranscript(transcript, promptOpts.maxTranscriptChars, video.duration);
    const transcriptCut = cap.cut ? { coveredSec: cap.coveredSec, totalChars: cap.totalChars } : null;
    if (cap.cut) WLA_HOST.log("INFO", `Transcript for ${videoId} cut to ${promptOpts.maxTranscriptChars} of ${cap.totalChars} chars`);
    const builtPrompt = WLA_PROMPTS.buildPrompt(video, comments, transcript, transcriptLang, promptOpts);
    await setCachedDebugInfo(videoId, { transcript, transcriptStatus, transcriptError, prompt: builtPrompt });
    if (WLA_HOST.currentVideoId === videoId) WLA_HOST.onDebugInfo(videoId);

    const data = await WLA_AI.analyze(video, comments, transcript, transcriptLang, promptOpts);
    await setCachedAnalysis(videoId, data, { transcriptCut });
    WLA_HOST.log("INFO", `Analysis complete for ${videoId}`);

    // Don't clobber the panels if the user has moved on to another video
    if (WLA_HOST.currentVideoId === videoId) {
      renderAnalysis(data, transcriptStatus, transcriptCut);
      setAiStatus("Generated just now", { refresh: videoId });
    }
  } catch (err) {
    WLA_HOST.log("ERROR", `AI analysis failed for ${videoId}: ${err.message}`);
    if (WLA_HOST.currentVideoId === videoId) {
      if (err.message === "NO_API_KEY") {
        setAiPanelsNoKey();
      } else {
        setAiLoading(false);
        setAiStatus(`Analysis failed: ${err.message}`, { error: true, refresh: videoId });
      }
    }
  } finally {
    if (analysisInFlightFor === videoId) analysisInFlightFor = null;
  }
}

// ── Debug info cache (transcript + prompt, unbounded) ─────────────────────────
async function getCachedDebugInfo(videoId) {
  const key = `debug:${videoId}`;
  const obj = await browser.storage.local.get(key);
  return obj[key] ?? null;
}

async function setCachedDebugInfo(videoId, info) {
  await browser.storage.local.set({ [`debug:${videoId}`]: info });
}

// ── Transcript cache (storage.local, persistent) ─────────────────────────────
// Keyed by `transcript:${videoId}`. Stores { transcript, language, status, pick, fetchedAt }.
// Bump TRANSCRIPT_PICK_VERSION whenever the harvester's output changes in a way that makes
// previously cached "ok" transcripts wrong: 2 = a dubbed track was chosen, 3 = harvester
// cut every transcript at 10,000 characters (it now returns the full transcript).
const TRANSCRIPT_PICK_VERSION = 3;
// "ok" and "none" are stable facts → always reuse. "offline" is transient →
// never cache so the harvester is retried once it's back up.
async function getCachedTranscript(videoId) {
  const key = `transcript:${videoId}`;
  const obj = await browser.storage.local.get(key);
  return obj[key] ?? null;
}

async function setCachedTranscript(videoId, { transcript, language, status }) {
  if (status === "offline") return; // don't persist transient failures
  await browser.storage.local.set({
    [`transcript:${videoId}`]: { transcript, language, status, pick: TRANSCRIPT_PICK_VERSION, fetchedAt: Date.now() },
  });
}

// ── Analysis cache (storage.local, bounded) ───────────────────────────────────
async function getCachedAnalysis(videoId) {
  const key = `analysis:${videoId}`;
  const obj = await browser.storage.local.get(key);
  return obj[key] ?? null;
}

async function setCachedAnalysis(videoId, data, { transcriptCut = null } = {}) {
  const settings = await WLA_AI.getSettings();
  await browser.storage.local.set({
    [`analysis:${videoId}`]: { data, ts: Date.now(), provider: settings.provider, model: settings.model, outputLanguage: settings.outputLanguage, transcriptCut },
  });

  const { analysisIndex = [] } = await browser.storage.local.get("analysisIndex");
  const idx = analysisIndex.filter(id => id !== videoId);
  idx.push(videoId);
  while (idx.length > ANALYSIS_CACHE_MAX) {
    const evict = idx.shift();
    await browser.storage.local.remove(`analysis:${evict}`);
  }
  await browser.storage.local.set({ analysisIndex: idx });
}

// ── AI panel rendering ────────────────────────────────────────────────────────
function aiContent(section) {
  return document.querySelector(`.ai-content[data-section="${section}"]`);
}

function setAiStatus(text, opts = {}) {
  document.querySelectorAll(".ai-status").forEach(el => {
    el.classList.toggle("error", !!opts.error);
    el.innerHTML = "";
    if (!text) return;
    const span = document.createElement("span");
    span.textContent = text;
    el.appendChild(span);
    if (opts.refresh) {
      const btn = document.createElement("button");
      btn.className = "ai-refresh";
      btn.textContent = "↻ Refresh";
      btn.title = "Re-run the AI analysis for this video";
      btn.addEventListener("click", () => ensureAnalysis(opts.refresh, true));
      el.appendChild(btn);
    }
  });
}

function setAiPanelsNoKey() {
  setAiLoading(false);
  setAiStatus("");
  for (const [section, label] of [
    ["summary",   "Generate a summary"],
    ["takeaways", "Extract key takeaways"],
    ["sentiment", "Analyze comment sentiment"],
    ["tags",      "Tag this video"],
  ]) {
    const wrap = aiContent(section);
    if (!wrap) continue;
    const btn = document.createElement("button");
    btn.className = "btn-setup-ai";
    btn.textContent = "Set up AI…";
    btn.title = label;
    btn.addEventListener("click", () => WLA_HOST.openSettings());
    wrap.innerHTML = "";
    wrap.appendChild(btn);
  }
}

// While analysis runs, the accordions are hidden and a single centred
// animation takes their place. Clear the sections so a failed run doesn't
// reveal the previous video's results.
function setAiPanelsLoading() {
  document.querySelectorAll(".ai-content").forEach(el => { el.innerHTML = ""; });
  setAiLoading(true);
}

function setAiLoading(loading) {
  document.querySelector(".acc-group").hidden = loading;
  document.getElementById("ai-loading").hidden = !loading;
}

// transcriptCut: { coveredSec, totalChars } when only the start of a long
// transcript was sent, else null.
function renderAnalysis(data, transcriptStatus, transcriptCut = null) {
  setAiLoading(false);
  // Summary — paragraphs, optional no-transcript note, optional clickbait answer
  const summaryParts = data.summary
    .split(/\n+/)
    .filter(Boolean)
    .map(p => `<p class="summary-p">${escHtml(p)}</p>`)
    .join("");
  let noTranscriptNote = "";
  if (data.takeaways === null) {
    if (transcriptStatus === "offline") {
      noTranscriptNote = `<p class="no-transcript-note transcript-offline">Transcript service offline — summary based on metadata only</p>`;
    } else {
      noTranscriptNote = `<p class="no-transcript-note">No transcript available — summary based on metadata only</p>`;
    }
  }
  const clickbaitBlock = data.clickbait
    ? `<div class="clickbait-answer"><span class="clickbait-label">Click-bait answer</span>${escHtml(data.clickbait)}</div>`
    : "";
  let cutNote = "";
  if (transcriptCut) {
    const upTo = transcriptCut.coveredSec != null ? `the first ${WLA_PROMPTS.formatSeconds(transcriptCut.coveredSec)}` : "the start";
    const tokens = Math.round(transcriptCut.totalChars / 4000);
    cutNote = `<p class="no-transcript-note transcript-cut">Long transcript — only ${upTo} was analysed. ` +
      `<button class="ai-full-transcript" title="Sends the whole transcript (about ${tokens}k tokens), which costs more">Analyse full transcript</button></p>`;
  }
  aiContent("summary").innerHTML = summaryParts + noTranscriptNote + cutNote + clickbaitBlock;
  const fullBtn = aiContent("summary").querySelector(".ai-full-transcript");
  if (fullBtn) fullBtn.addEventListener("click", () => ensureAnalysis(WLA_HOST.currentVideoId, true, { fullTranscript: true }));

  // Key takeaways
  if (!data.takeaways) {
    aiContent("takeaways").innerHTML = `<p class="placeholder-note">No transcript available for this video.</p>`;
  } else {
    const items = data.takeaways.map(t => {
      const tsAttr    = (t.ts != null) ? ` ts="${t.ts}"` : "";
      const labelAttr = t.label ? ` label="${escAttr(t.label)}"` : "";
      const whyAttr   = t.why ? ` why="${escAttr(t.why)}"` : "";
      return `<wla-takeaway${tsAttr} point="${escAttr(t.point)}"${labelAttr}${whyAttr}></wla-takeaway>`;
    }).join("");
    aiContent("takeaways").innerHTML = `<div class="takeaways-list">${items || `<p class="placeholder-note">No key takeaways identified.</p>`}</div>`;
  }

  // Tags
  const chip = t => `<span class="ai-chip">${escHtml(t)}</span>`;
  const tagsEl = aiContent("tags");
  if (tagsEl) tagsEl.innerHTML = `
    <div class="ai-chips">
      <div class="ai-chip-group-label">Watch context</div>
      ${data.tags.context.map(chip).join("") || `<span class="placeholder-note">none</span>`}
      <div class="ai-chip-group-label">Content type</div>
      ${data.tags.type.map(chip).join("") || `<span class="placeholder-note">none</span>`}
    </div>`;

  // Sentiment: brief headline bar + legend, then the themes
  const s = data.sentiment;
  if (!s) {
    aiContent("sentiment").innerHTML = `<p class="placeholder-note">No comments available for this video.</p>`;
    return;
  }
  const themes = (s.themes ?? []).map(t => {
    const sign = t.tone === 'positive'
      ? `<span class="theme-sign theme-sign-pos">+</span>`
      : `<span class="theme-sign theme-sign-neg">&#8722;</span>`;
    return `
    <div class="theme-item ${t.tone}">
      <span class="theme-title">${sign}${escHtml(t.theme)}</span>
      ${t.quote ? `<span class="theme-quote">"${escHtml(t.quote)}"</span>` : ""}
    </div>`;
  }).join("");
  aiContent("sentiment").innerHTML = `
    <wla-sentiment-bar
      positive="${Number(s.positive) || 0}"
      neutral="${Number(s.neutral) || 0}"
      negative="${Number(s.critical) || 0}"
      style="margin-bottom:var(--space-3)"
    ></wla-sentiment-bar>
    <div class="theme-list">${themes || `<p class="placeholder-note">No clear themes found.</p>`}</div>`;
}

// ── Utilities ─────────────────────────────────────────────────────────────────
function sendMessage(msg) {
  return new Promise((resolve, reject) => {
    browser.runtime.sendMessage(msg, (response) => {
      if (browser.runtime.lastError) {
        reject(new Error(browser.runtime.lastError.message));
        return;
      }
      if (!response || !response.ok) {
        reject(new Error(response?.error ?? "Unknown error from background script"));
        return;
      }
      resolve(response);
    });
  });
}

function escHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escAttr(str) { return escHtml(str); }

function formatRelativeTime(date) {
  const secs = Math.floor((Date.now() - date.getTime()) / 1000);
  if (secs < 5)  return "just now";
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}
