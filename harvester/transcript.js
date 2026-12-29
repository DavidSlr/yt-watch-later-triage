// Transcript fetching via yt-caption-kit, which handles YouTube's session
// requirements without needing a real browser. Public videos only.

import {
  YtCaptionKit,
  TranscriptsDisabled,
  NoTranscriptFound,
  VideoUnavailable,
  AgeRestricted,
  PoTokenRequired,
  RequestBlocked,
  IpBlocked,
} from "yt-caption-kit";

const api = new YtCaptionKit();

// Serialize fetches one at a time to avoid hammering YouTube.
let queue = Promise.resolve();
export function fetchTranscript(videoId) {
  const run = () => doFetch(videoId);
  const result = queue.then(run, run);
  queue = result.then(() => {}, () => {});
  return result;
}

async function doFetch(videoId) {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const job = { videoId, startedAt, durationMs: 0, outcome: null, step: "fetch", message: null };

  try {
    const track = pickTrack([...(await api.list(videoId))]);
    if (!track) {
      job.durationMs = Date.now() - t0;
      job.outcome = "no_transcript";
      job.message = "no caption tracks";
      return { status: "none", transcript: null, job };
    }
    const transcript = await track.fetch();

    const text = snippetsToString(transcript.snippets);
    job.durationMs = Date.now() - t0;
    job.outcome = "ok";
    job.message = `${transcript.snippets.length} snippets, lang=${transcript.languageCode}, generated=${transcript.isGenerated}`;
    return { status: "ok", transcript: text, language: transcript.languageCode, job };
  } catch (e) {
    job.durationMs = Date.now() - t0;

    if (e instanceof TranscriptsDisabled || e instanceof NoTranscriptFound) {
      job.outcome = "no_transcript";
      job.message = e.message || e.constructor.name;
      return { status: "none", transcript: null, job };
    }

    if (e instanceof VideoUnavailable || e instanceof AgeRestricted) {
      job.outcome = "no_transcript";
      job.message = e.constructor.name;
      return { status: "none", transcript: null, job };
    }

    // PoTokenRequired / RequestBlocked / IpBlocked — transient, not the video's fault
    job.outcome = "error";
    job.message = (e && e.message ? e.message : String(e)).slice(0, 400);
    return { status: "error", transcript: null, job };
  }
}

// Pick the track in the language spoken in the video. YouTube's auto-generated
// (ASR) track is transcribed from the audio, so its language is the spoken one.
// Videos with AI-dubbed audio get an extra ASR track per dub. Those carry a
// `variant` URL param "timing-optimized"; the original-audio track either has
// no variant at all or a different one (seen: "unified"). So the original is
// the ASR track without a variant, else the one whose variant isn't the dub
// marker. If several ASR tracks remain indistinguishable, we can't tell which is
// the original, so don't guess (the list is alphabetical, i.e. arbitrary): fall
// through to the en/de preference instead.
// Prefer a manually-created track in the original language, then the ASR track.
const DUB_VARIANT = "timing-optimized";
const FALLBACK_LANGUAGES = ["en", "de", "en-US", "en-GB"];
const variantOf = (t) => new URL(t.url).searchParams.get("variant");
function findOriginalAsr(generated) {
  if (generated.length <= 1) return generated[0] ?? null;
  const plain = generated.filter(t => variantOf(t) === null);
  if (plain.length === 1) return plain[0];
  if (plain.length === 0) {
    const nonDub = generated.filter(t => variantOf(t) !== DUB_VARIANT);
    if (nonDub.length === 1) return nonDub[0];
  }
  return null;
}
function pickTrack(tracks) {
  const asr = findOriginalAsr(tracks.filter(t => t.isGenerated));
  if (asr) {
    const base = (code) => code.split("-")[0];
    return tracks.find(t => !t.isGenerated && base(t.languageCode) === base(asr.languageCode)) ?? asr;
  }
  for (const lang of FALLBACK_LANGUAGES) {
    const t = tracks.find(t => t.languageCode === lang);
    if (t) return t;
  }
  return tracks[0] ?? null;
}

function snippetsToString(snippets) {
  const lines = [];
  let lastMarkerSec = -60;
  for (const s of snippets) {
    const text = (s.text || "").replace(/\n/g, " ").trim();
    if (!text) continue;
    const sec = Math.floor(s.start);
    if (sec - lastMarkerSec >= 10) {
      lines.push(`[${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}]`);
      lastMarkerSec = sec;
    }
    lines.push(text);
  }
  // Full transcript: the extension decides how much of it goes to the model
  // (see WLA_PROMPTS.capTranscript), so nothing is thrown away here.
  return lines.join(" ").replace(/\s+/g, " ").trim();
}

export function getDiagnostics() {
  return { backend: "yt-caption-kit" };
}
