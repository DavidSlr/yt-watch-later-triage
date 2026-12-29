// The flyout on YouTube video pages: summary, takeaways and comment sentiment
// for the video being watched. content.js shows this page in an iframe, so the
// API key and AI calls stay in the extension, out of reach of youtube.com.
// The analysis itself lives in analysis.js.

const videoId = new URLSearchParams(location.search).get("v");
let video = null;

const WLA_HOST = {
  currentVideoId: videoId,
  getVideo: () => video,
  openSettings: () => openWatchLater({ settings: true }),
  onDebugInfo: () => {},
  log: (level, ...args) => (level === "ERROR" ? console.error : console.log)("[WLA flyout]", ...args),
};

function openWatchLater({ settings = false } = {}) {
  return sendMessage({ type: "open_watch_later", settings });
}

// Talk to the content script of the YouTube page this flyout sits in. Goes
// through the background: Firefox gives extension pages inside a website no
// browser.tabs.
function sendToPage(message) {
  return sendMessage({ type: "to_page", message });
}

function closeFlyout() {
  sendToPage({ type: "cs_close_flyout" });
}

async function start() {
  try {
    video ??= (await sendToPage({ type: "cs_fetch_video_info", videoId })).video;
  } catch (err) {
    WLA_HOST.log("ERROR", `Could not read video details: ${err.message}`);
    document.getElementById("ai-loading").hidden = true;
    setAiStatus(`Could not read this video's details: ${err.message}`, { error: true });
    return;
  }
  ensureAnalysis(videoId);
}

document.getElementById("open-list").addEventListener("click", () => openWatchLater());
document.getElementById("open-settings").addEventListener("click", () => WLA_HOST.openSettings());
document.getElementById("close-flyout").addEventListener("click", closeFlyout);
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeFlyout(); });

aiContent("takeaways").addEventListener("wla-seek", (e) => {
  sendToPage({ type: "cs_seek", seconds: e.detail.seconds });
});

// Settings are saved in the Watch Later tab; pick them up here (first API key,
// another language). An analysis that is still valid comes from the cache.
browser.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.aiSettings) start();
});

start();
