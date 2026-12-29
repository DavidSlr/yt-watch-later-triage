// All YouTube API calls are routed through a content script running inside a
// real youtube.com tab. Requests originating from that context are
// indistinguishable from YouTube's own JS, avoiding bot-detection 403s.

// Must match WLA_CS_VERSION in content.js. The background only proxies through
// a tab whose content script reports this version, reloading any stale tab —
// so it never silently uses a tab running outdated code.
const WLA_EXPECTED_CS_VERSION = 13;

// URL for the local Playwright transcript microservice. Configurable via AI
// settings; callers read this from storage, but we expose the default here.

// ---------------------------------------------------------------------------
// Embed referrer fix
// ---------------------------------------------------------------------------
// YouTube requires a valid HTTP Referer on /embed/ requests (error 153
// otherwise). Extension pages (moz-extension://) never send one, so we inject
// a youtube.com Referer on embed sub_frame requests.
const debugState = {
  startedAt: new Date().toISOString(),
  webRequestListenerRegistered: false,
  embedRequestsModified: 0,
  lastEmbedUrl: null,
  lastEmbedModifiedAt: null,
  errors: [],
};

try {
  browser.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
      // The page selects the Referer per embed strategy via the wla_ref param
      let referer = "https://www.youtube.com/";
      try {
        const custom = new URL(details.url).searchParams.get("wla_ref");
        if (custom && /^https:\/\//.test(custom)) referer = custom;
      } catch (_) {}

      const headers = details.requestHeaders.filter(
        (h) => h.name.toLowerCase() !== "referer"
      );
      headers.push({ name: "Referer", value: referer });
      debugState.embedRequestsModified++;
      debugState.lastEmbedUrl = details.url;
      debugState.lastRefererUsed = referer;
      debugState.lastEmbedModifiedAt = new Date().toISOString();
      return { requestHeaders: headers };
    },
    {
      urls: [
        "*://www.youtube-nocookie.com/embed/*",
        "*://www.youtube.com/embed/*",
      ],
      types: ["sub_frame"],
    },
    ["blocking", "requestHeaders"]
  );
  debugState.webRequestListenerRegistered = true;
} catch (err) {
  debugState.errors.push(`webRequest listener registration failed: ${err.message}`);
  console.error("[WLA background] webRequest listener:", err);
}

// Toolbar icon: on a YouTube video page, toggle the flyout that analyses this
// video. Anywhere else, open the Watch Later tab.
browser.action.onClicked.addListener(async (tab) => {
  if (!isYouTubeVideoUrl(tab?.url)) return openWatchLater();
  try {
    await ensureContentScript(tab.id);
    await sendToTab(tab.id, { type: "cs_toggle_flyout" });
  } catch (err) {
    debugState.errors.push(`flyout failed to open: ${err.message}`);
    console.error("[WLA background] flyout:", err);
    openWatchLater();
  }
});

// Keep in step with currentVideoIdFromUrl() in content.js
function isYouTubeVideoUrl(url) {
  try {
    const { hostname, pathname, searchParams } = new URL(url);
    if (hostname !== "www.youtube.com") return false;
    return (pathname === "/watch" && searchParams.has("v")) || /^\/(shorts|live)\/[\w-]+/.test(pathname);
  } catch (_) {
    return false;
  }
}

async function openWatchLater({ settings = false } = {}) {
  const pageUrl = browser.runtime.getURL("pages/watchlater.html");
  const existing = await browser.tabs.query({ url: pageUrl });
  if (existing.length > 0) {
    // Changing only the hash doesn't reload the page
    await browser.tabs.update(existing[0].id, { active: true, ...(settings && { url: `${pageUrl}#settings` }) });
    await browser.windows.update(existing[0].windowId, { focused: true });
  } else {
    await browser.tabs.create({ url: settings ? `${pageUrl}#settings` : pageUrl });
  }
}

// The user is looking at this tab, so only reload it if it has finished loading
// and still runs no (or outdated) content script.
async function ensureContentScript(tabId) {
  if (await tabHasCurrentCS(tabId)) return;
  if ((await browser.tabs.get(tabId)).status === "complete") await browser.tabs.reload(tabId);
  for (let i = 0; i < 40; i++) {
    await delay(250);
    if (await tabHasCurrentCS(tabId)) return;
  }
  throw new Error("The YouTube page did not respond");
}

// ---------------------------------------------------------------------------
// Message handler — proxy to YouTube tab content script
// ---------------------------------------------------------------------------
browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "get_debug") {
    sendResponse({ ok: true, debug: debugState });
    return false;
  }

  if (message.type === "open_watch_later") {
    openWatchLater({ settings: message.settings })
      .then(() => sendResponse({ ok: true }))
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  // From the flyout to the content script of the YouTube page it sits in
  if (message.type === "to_page") {
    sendToTab(sender.tab.id, message.message)
      .then(r => sendResponse(r))
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === "fetch_wl") {
    proxyViaYouTubeTab({ type: "cs_fetch_wl", continuation: message.continuation ?? null })
      .then(r => sendResponse(r))
      .catch(err => {
        console.error("[WLA background] fetch_wl:", err);
        sendResponse({ ok: false, error: err.message });
      });
    return true;
  }

  if (message.type === "fetch_comments") {
    const request = { type: "cs_fetch_comments", videoId: message.videoId, limit: message.limit };
    // The flyout already sits in a YouTube tab: use that one
    (isYouTubeVideoUrl(sender.tab?.url) ? sendToTab(sender.tab.id, request) : proxyViaYouTubeTab(request))
      .then(r => sendResponse(r))
      .catch(err => {
        console.error("[WLA background] fetch_comments:", err);
        sendResponse({ ok: false, error: err.message });
      });
    return true;
  }

  if (message.type === "fetch_transcript") {
    fetchTranscriptViaHarvester(message.videoId, message.harvesterUrl)
      .then(r => sendResponse(r))
      .catch(err => {
        console.error("[WLA background] fetch_transcript:", err);
        sendResponse({ ok: true, transcript: null, status: "offline", error: err.message });
      });
    return true;
  }

  if (message.type === "remove_video") {
    proxyViaYouTubeTab({
      type: "cs_remove_video",
      videoId: message.videoId,
      setVideoId: message.setVideoId,
      removeEndpoint: message.removeEndpoint,
    })
      .then(r => sendResponse(r))
      .catch(err => {
        console.error("[WLA background] remove_video:", err);
        sendResponse({ ok: false, error: err.message });
      });
    return true;
  }
});

// ---------------------------------------------------------------------------
// YouTube tab management
// ---------------------------------------------------------------------------
let cachedYtTabId = null;

async function proxyViaYouTubeTab(message) {
  const tabId = await getOrCreateYouTubeTab();
  return sendToTab(tabId, message);
}

const DEFAULT_HARVESTER_URL = "http://localhost:47823";

// ---------------------------------------------------------------------------
// Transcript fetch via the local yt-caption-kit harvester service.
// Returns { ok, transcript, language, status } where status is "ok" | "none" | "offline".
// ---------------------------------------------------------------------------
async function fetchTranscriptViaHarvester(videoId, harvesterUrl) {
  const base = (harvesterUrl || DEFAULT_HARVESTER_URL).replace(/\/$/, "");
  let resp;
  try {
    resp = await fetch(`${base}/transcript?v=${encodeURIComponent(videoId)}`, {
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    return { ok: true, transcript: null, status: "offline", error: e.message };
  }
  if (resp.ok) {
    const json = await resp.json().catch(() => ({}));
    return { ok: true, transcript: json.transcript || null, language: json.language || null, status: "ok" };
  }
  if (resp.status === 404) {
    return { ok: true, transcript: null, status: "none" };
  }
  const body = await resp.text().catch(() => "");
  return { ok: true, transcript: null, status: "offline", error: `HTTP ${resp.status}: ${body.slice(0, 200)}` };
}

async function getOrCreateYouTubeTab() {
  // Verify cached tab is still alive AND runs the current content-script version
  if (cachedYtTabId !== null) {
    try {
      const tab = await browser.tabs.get(cachedYtTabId);
      if (tab && !tab.discarded && await tabHasCurrentCS(cachedYtTabId)) return cachedYtTabId;
    } catch (_) {}
    cachedYtTabId = null;
  }

  // Try any existing YouTube tab already running the current content script
  const tabs = await browser.tabs.query({ url: "*://*.youtube.com/*" });
  for (const tab of tabs) {
    if (tab.discarded) continue;
    if (await tabHasCurrentCS(tab.id)) {
      cachedYtTabId = tab.id;
      return cachedYtTabId;
    }
  }

  // None are current. Either the content scripts are orphaned (extension just
  // reloaded) or all tabs run stale code (manifest/script changed). Reload one
  // in place (prefer a non-active tab) to get the current content + mainworld
  // scripts, rather than silently proxying through outdated code.
  const reloadTarget = tabs.find(t => !t.active && !t.discarded) ?? tabs.find(t => !t.discarded);
  if (reloadTarget) {
    await browser.tabs.reload(reloadTarget.id);
    cachedYtTabId = reloadTarget.id;
    await waitForTabLoad(cachedYtTabId);
    await delay(400); // let content script initialise
    if (await tabHasCurrentCS(cachedYtTabId)) return cachedYtTabId;
    cachedYtTabId = null;
  }

  // No usable tab at all — open a background one
  const tab = await browser.tabs.create({ url: "https://www.youtube.com", active: false });
  cachedYtTabId = tab.id;
  await waitForTabLoad(cachedYtTabId);
  await delay(400); // let content script initialise
  return cachedYtTabId;
}

// True only if the tab's content script answers AND reports the current version.
async function tabHasCurrentCS(tabId) {
  try {
    const resp = await sendToTab(tabId, { type: "cs_ping" });
    return !!resp && resp.version === WLA_EXPECTED_CS_VERSION;
  } catch (_) {
    return false;
  }
}

function sendToTab(tabId, message) {
  return new Promise((resolve, reject) => {
    browser.tabs.sendMessage(tabId, message, (response) => {
      if (browser.runtime.lastError) {
        reject(new Error(browser.runtime.lastError.message));
      } else if (!response) {
        reject(new Error("No response from content script — try reloading the YouTube tab"));
      } else {
        resolve(response);
      }
    });
  });
}

function waitForTabLoad(tabId) {
  return new Promise((resolve) => {
    const listener = (id, info) => {
      if (id === tabId && info.status === "complete") {
        browser.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };
    browser.tabs.onUpdated.addListener(listener);
    setTimeout(resolve, 10000); // safety fallback
  });
}

function delay(ms) {
  return new Promise(r => setTimeout(r, ms));
}
