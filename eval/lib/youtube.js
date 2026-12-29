// Anonymous (logged-out) YouTube access for building frozen eval inputs.
// Metadata comes from the public watch page; comments use the same two-step
// InnerTube /next flow as content.js, reusing its shipped extraction code.

import { findCommentsContinuation, extractCommentTexts, buildContext } from "./shipped.js";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0";
// Skip the EU consent interstitial (logged-out requests from Germany get it).
const COOKIE = "SOCS=CAI; CONSENT=YES+cb";

function extractJsonAfter(html, marker) {
  const i = html.indexOf(marker);
  if (i < 0) return null;
  let start = html.indexOf("{", i);
  let depth = 0, inStr = false, esc = false;
  for (let j = start; j < html.length; j++) {
    const c = html[j];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}") { depth--; if (depth === 0) return JSON.parse(html.slice(start, j + 1)); }
  }
  return null;
}

export function formatDuration(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export async function fetchWatchPage(videoId) {
  const resp = await fetch(`https://www.youtube.com/watch?v=${videoId}&hl=en&persist_hl=1`, {
    headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.8", Cookie: COOKIE },
  });
  if (!resp.ok) throw new Error(`watch page HTTP ${resp.status}`);
  const html = await resp.text();
  const player = extractJsonAfter(html, "ytInitialPlayerResponse =");
  const initial = extractJsonAfter(html, "ytInitialData =");
  const clientVersion = html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/)?.[1] ?? "2.20250101.00.00";
  const visitorData = html.match(/"VISITOR_DATA":"([^"]+)"/)?.[1] ?? "";
  return { player, initial, cfg: { clientVersion, visitorData } };
}

export function parseMetadata(videoId, player) {
  const d = player?.videoDetails ?? {};
  const mf = player?.microformat?.playerMicroformatRenderer ?? {};
  const lengthSeconds = Number(d.lengthSeconds) || 0;
  const fullDescription = d.shortDescription ?? "";
  return {
    videoId,
    title: d.title ?? "",
    channel: d.author ?? "",
    lengthSeconds,
    // Same strings the playlist renderer gives the extension (lengthText "M:SS").
    duration: formatDuration(lengthSeconds),
    uploadDate: mf.publishDate ? mf.publishDate.slice(0, 10) : "",
    // The extension only sees the playlist's descriptionSnippet (first ~100-150
    // characters of the description), so mimic that instead of the full text.
    description: fullDescription.replace(/\s+/g, " ").trim().slice(0, 150),
    category: mf.category ?? "",
    defaultAudioLanguage: d.defaultAudioLanguage ?? null,
    playable: player?.playabilityStatus?.status ?? "UNKNOWN",
  };
}

async function innertubeNext(body, cfg) {
  const resp = await fetch("https://www.youtube.com/youtubei/v1/next?prettyPrint=false", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": UA,
      Cookie: COOKIE,
      "X-YouTube-Client-Name": "1",
      "X-YouTube-Client-Version": cfg.clientVersion,
      "X-Origin": "https://www.youtube.com",
    },
    body: JSON.stringify({ context: buildContext(cfg), ...body }),
  });
  if (!resp.ok) throw new Error(`InnerTube next HTTP ${resp.status}`);
  return resp.json();
}

// Mirrors content.js handleFetchComments (limit 30 = what watchlater.js asks for).
export async function fetchComments(videoId, cfg, initialData = null, limit = 30) {
  const first = initialData ?? await innertubeNext({ videoId }, cfg);
  let token = findCommentsContinuation(first);
  if (!token && initialData) token = findCommentsContinuation(await innertubeNext({ videoId }, cfg));
  if (!token) throw new Error("No comments continuation found (comments may be disabled)");
  const second = await innertubeNext({ continuation: token }, cfg);
  return extractCommentTexts(second).slice(0, limit);
}

// Anonymous search, used only to discover candidate videos for the frozen set.
export async function search(query, cfg) {
  const resp = await fetch("https://www.youtube.com/youtubei/v1/search?prettyPrint=false", {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": UA, Cookie: COOKIE },
    body: JSON.stringify({ context: buildContext(cfg), query, params: "EgIQAQ%3D%3D" /* videos only */ }),
  });
  if (!resp.ok) throw new Error(`search HTTP ${resp.status}`);
  const data = await resp.json();
  const out = [];
  (function walk(o, depth) {
    if (!o || typeof o !== "object" || depth > 20) return;
    const v = o.videoRenderer;
    if (v?.videoId) {
      out.push({
        videoId: v.videoId,
        title: v.title?.runs?.map(r => r.text).join("") ?? "",
        channel: v.ownerText?.runs?.[0]?.text ?? "",
        duration: v.lengthText?.simpleText ?? "",
        views: v.viewCountText?.simpleText ?? "",
      });
      return;
    }
    for (const k of Object.keys(o)) walk(o[k], depth + 1);
  })(data, 0);
  return out;
}
