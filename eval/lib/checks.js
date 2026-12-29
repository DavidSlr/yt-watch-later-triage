// Deterministic checks on one model output. Schema checks run on the RAW JSON
// (after the shipped fence stripping), because the shipped parseAnalysis()
// silently coerces bad enum values (e.g. any label -> "simple"). The UI would
// hide those errors, but they are still model mistakes.

// A check is `true` (pass), `false` (fail) or `null` (not applicable).
// An output is a "good analysis" when no hard check is false.
// quotesNotFabricated, not quotesVerbatim: trimming a long comment to fit the
// 30-word limit is misquoting (tracked separately), not hallucination.
import { WLA_AI } from "./shipped.js";

export const HARD_CHECKS = ["parseOk", "schemaOk", "listExact", "tsInRange", "quotesNotFabricated", "sentimentSumOk", "languageOk"];

const CONTEXT = ["quick watch", "deep dive", "passive listening"];
const TYPES = ["tutorial", "commentary", "demo", "talk", "documentary", "entertainment", "news", "review"];
const LABELS = ["simple", "visual", "in depth", "worth watching"]; // the last one: runs before 2026-12-26
const TONES = ["positive", "negative"];

// ---------------------------------------------------------------------------
// List detection: "N ways/tips/..." in the title -> N takeaways expected.
// ---------------------------------------------------------------------------
const LIST_NOUN = /(ways|tips|tipps|tricks|things|reasons|mistakes|rules|commands|steps|hacks|myths|problems|jokes|secrets|ideas|dinge|fehler|gründe|regeln|wege|astuces|erreurs|conseils|consejos|trucos|errores)$/i;
export function listCount(title) {
  const words = title.replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    if (!/^\d{1,3}$/.test(words[i])) continue;
    const n = Number(words[i]);
    if (n < 2 || n > 100) continue;
    for (let j = i + 1; j <= i + 3 && j < words.length; j++) {
      if (LIST_NOUN.test(words[j])) return n;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Transcript markers: "[M:SS]" / "[H:MM:SS]" seek points the prompt tells the
// model to use. Returns [{sec, text}] windows.
// ---------------------------------------------------------------------------
export function transcriptWindows(transcript) {
  if (!transcript) return [];
  const re = /\[(\d+):(\d{2})\]/g;
  const out = [];
  let m, last = null;
  while ((m = re.exec(transcript))) {
    if (last) last.text = transcript.slice(last.end, m.index);
    last = { sec: Number(m[1]) * 60 + Number(m[2]), end: re.lastIndex, text: "" };
    out.push(last);
  }
  if (last) last.text = transcript.slice(last.end);
  return out;
}

const norm = (s) => String(s ?? "").normalize("NFKC").toLowerCase()
  .replace(/[\u2018\u2019\u201a\u201b`´]/g, "'").replace(/[\u201c\u201d\u201e«»"]/g, "")
  .replace(/[^\p{L}\p{N}' ]+/gu, " ").replace(/\s+/g, " ").trim();

// A quote counts as verbatim if every "..."-separated fragment appears in one
// comment (after case/whitespace/punctuation normalization).
export function quoteIsVerbatim(quote, comments) {
  const frags = String(quote).split(/\.{3}|…|\[\.\.\.\]/).map(norm).filter(f => f.length >= 3);
  if (!frags.length) return true;
  return comments.some(c => { const nc = norm(c); return frags.every(f => nc.includes(f)); });
}

// "verbatim" | "edited" | "fabricated". Edited: at least 70% of the quote's
// words (all lengths, multiset) occur in one comment, i.e. the model trimmed,
// spliced or lightly reworded a real comment. Below that: fabricated.
export function quoteKind(quote, comments) {
  if (quoteIsVerbatim(quote, comments)) return "verbatim";
  const qw = norm(quote).split(" ").filter(Boolean);
  if (!qw.length) return "verbatim";
  let best = 0;
  for (const c of comments) {
    const bag = new Map();
    for (const w of norm(c).split(" ")) bag.set(w, (bag.get(w) ?? 0) + 1);
    let hit = 0;
    for (const w of qw) if (bag.get(w) > 0) { hit++; bag.set(w, bag.get(w) - 1); }
    best = Math.max(best, hit / qw.length);
  }
  return best >= 0.7 ? "edited" : "fabricated";
}

// ---------------------------------------------------------------------------
// Tiny stopword language guesser for the free-text fields (en/de/fr/es).
// ---------------------------------------------------------------------------
const STOP = {
  en: "the and is of to in that it for you with this are on be not as can your how what they from about".split(" "),
  de: "der die das und ist nicht ein eine zu mit sich auf für von den dem im wie auch werden sie es man wird".split(" "),
  fr: "le la les et est des une un pour que qui dans pas sur avec vous plus ce du au sont".split(" "),
  es: "el la los las y es de que en un una para con no por se del lo como más sus al".split(" "),
};
export function guessLanguage(text) {
  const words = norm(text).split(" ");
  let best = null, bestScore = 0;
  for (const [lang, sw] of Object.entries(STOP)) {
    const set = new Set(sw);
    const score = words.filter(w => set.has(w)).length;
    if (score > bestScore) { best = lang; bestScore = score; }
  }
  return bestScore >= 3 ? best : null;
}

// Content-word overlap, used to check that a takeaway's ts points at the
// passage that discusses it.
const tokens = (s) => new Set(norm(s).split(" ").filter(w => w.length >= 4));
function overlap(a, bSet) { let n = 0; for (const w of a) if (bSet.has(w)) n++; return n; }

export function checkCase(rec, snap, { videoLanguage, clickbaitLabel }) {
  const v = [];
  const raw = rec.raw ?? "";
  const hasTranscript = !!snap.transcript;
  const hasComments = (snap.comments?.length ?? 0) > 0;
  const c = {};

  // --- JSON -----------------------------------------------------------------
  let first = null;
  try { first = JSON.parse(raw.trim()); } catch {}
  c.jsonFirstTry = first !== null && typeof first === "object";
  c.parseOk = !!rec.parsed && !rec.parseError;
  let d = null;
  if (c.parseOk) {
    // Same cleaning as the shipped parser, to inspect the un-normalized object.
    d = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, ""));
  }
  c.neededFenceStrip = c.parseOk && !c.jsonFirstTry;
  if (!c.parseOk) {
    v.push(rec.modelFailure ? "no_output" : "invalid_json");
    return { ...c, schemaOk: false, listExact: null, listWithin10pct: null, tsInRange: null, tsPresent: null, tsMonotonic: null, tsOnMarkerShare: null, tsRelevantShare: null, tsReadAsMSSShare: null, quotesVerbatim: null, quotesNotFabricated: null, quoteVerbatimShare: null, quoteFabricatedShare: null, sentimentSumOk: null, languageOk: false, clickbaitAgrees: null, violations: v, counts: {} };
  }

  // --- Schema ---------------------------------------------------------------
  if (typeof d.summary !== "string" || !d.summary.trim()) v.push("summary_missing");
  if (!(d.clickbait === null || typeof d.clickbait === "string")) v.push("clickbait_type");
  const tk = d.takeaways;
  if (hasTranscript && !Array.isArray(tk)) v.push("takeaways_missing_with_transcript");
  if (!hasTranscript && tk !== null && tk !== undefined) v.push("takeaways_without_transcript");
  if (Array.isArray(tk)) {
    for (const t of tk) {
      if (!t || typeof t.point !== "string" || !t.point.trim()) v.push("takeaway_point_missing");
      else if (!LABELS.includes(t.label)) v.push("takeaway_label_enum");
      // Current prompt: the marker text ("12:34"). A number is the older
      // contract (seconds); the shipped parser still accepts it (soft).
      if (!t || t.ts === null) continue;
      if (typeof t.ts === "number") v.push(Number.isInteger(t.ts) ? "ts_number" : "ts_not_integer");
      else if (WLA_AI.parseTimestamp(t.ts) === null) v.push("ts_type");
    }
  }
  // A plain string instead of a list is accepted by the shipped parser (soft).
  if (typeof d.tags?.context === "string" || typeof d.tags?.type === "string") v.push("tags_as_string");
  const ctx = WLA_AI.toTagList(d.tags?.context), typ = WLA_AI.toTagList(d.tags?.type);
  if (!Array.isArray(ctx) || ctx.length !== 1) v.push("tags_context_count");
  if (Array.isArray(ctx) && ctx.some(x => !CONTEXT.includes(x))) v.push("tags_context_enum");
  if (!Array.isArray(typ) || typ.length < 1 || typ.length > 2) v.push("tags_type_count");
  if (Array.isArray(typ) && typ.some(x => !TYPES.includes(x))) v.push("tags_type_enum");
  const s = d.sentiment;
  if (!hasComments && s !== null && s !== undefined) v.push("sentiment_without_comments");
  if (hasComments && (s === null || typeof s !== "object")) v.push("sentiment_missing_with_comments");
  if (s && typeof s === "object") {
    if (!Array.isArray(s.themes)) v.push("themes_missing");
    else {
      if (s.themes.length < 2 || s.themes.length > 4) v.push("themes_count");
      for (const t of s.themes) {
        if (!TONES.includes(t?.tone)) v.push("theme_tone_enum");
        if (t?.quote && String(t.quote).split(/\s+/).length > 30) v.push("quote_too_long");
      }
    }
  }
  const schemaViolations = v.filter(x => !["themes_count", "quote_too_long", "ts_number", "tags_as_string"].includes(x));
  c.schemaOk = schemaViolations.length === 0;

  // --- List detection ---------------------------------------------------------
  const n = listCount(snap.video.title);
  const nTk = Array.isArray(tk) ? tk.length : null;
  if (n && hasTranscript) {
    c.listExact = nTk === n;
    c.listWithin10pct = nTk != null && Math.abs(nTk - n) <= Math.max(1, Math.round(n * 0.1));
    if (!c.listExact) v.push("list_count_mismatch");
  } else { c.listExact = null; c.listWithin10pct = null; }

  // --- Timestamps -------------------------------------------------------------
  const windows = transcriptWindows(snap.transcript);
  const lengthSec = snap.meta?.lengthSeconds ?? 0;
  if (hasTranscript && Array.isArray(tk) && tk.length) {
    const ts = tk.map(t => WLA_AI.parseTimestamp(t?.ts));
    const nums = ts.filter(x => typeof x === "number");
    c.tsPresent = nums.length === ts.length;
    c.tsInRange = nums.every(x => x >= 0 && x <= lengthSec + 1);
    if (!c.tsInRange) v.push("ts_out_of_range");
    c.tsMonotonic = nums.every((x, i) => i === 0 || x >= nums[i - 1]);
    const markerSecs = new Set(windows.map(w => w.sec));
    c.tsOnMarkerShare = nums.length ? nums.filter(x => markerSecs.has(x)).length / nums.length : null;
    // Misreading "[3:11]" as 311 instead of 3*60+11 = 191.
    const asMSS = (x) => { const m = Math.floor(x / 100), ss = x % 100; return x >= 100 && ss < 60 && !markerSecs.has(x) && markerSecs.has(m * 60 + ss); };
    c.tsReadAsMSSShare = nums.length ? nums.filter(asMSS).length / nums.length : null;
    // Points past the last marker the model was given (allowing one minute):
    // on a cut transcript, those describe parts of the video it never saw.
    const lastMarker = windows.length ? windows[windows.length - 1].sec : null;
    c.tsBeyondSentShare = nums.length && lastMarker != null ? nums.filter(x => x > lastMarker + 60).length / nums.length : null;
    if (c.tsBeyondSentShare) v.push("ts_beyond_sent_transcript");
    // Relevance: is the window at ts (plus the next two) among the 3 best-matching
    // windows for the point? Lexical proxy, only meaningful on same-language text.
    const winTok = windows.map((w, i) => tokens(windows.slice(i, i + 3).map(x => x.text).join(" ")));
    const rel = [];
    for (const t of tk) {
      const sec = WLA_AI.parseTimestamp(t?.ts);
      if (sec === null || !windows.length) continue;
      const pt = tokens(t.point);
      if (pt.size < 2) continue;
      const scores = winTok.map(wt => overlap(pt, wt));
      if (Math.max(...scores) === 0) continue;
      let idx = windows.findIndex((w, i) => w.sec <= sec && (i === windows.length - 1 || windows[i + 1].sec > sec));
      if (idx < 0) { rel.push(false); continue; }
      const sorted = [...scores].sort((a, b) => b - a);
      rel.push(scores[idx] >= sorted[Math.min(2, sorted.length - 1)] && scores[idx] > 0);
    }
    c.tsRelevantShare = rel.length ? rel.filter(Boolean).length / rel.length : null;
    if (!c.tsPresent) v.push("ts_missing");
  } else { c.tsInRange = null; c.tsPresent = null; c.tsMonotonic = null; c.tsOnMarkerShare = null; c.tsRelevantShare = null; c.tsReadAsMSSShare = null; c.tsBeyondSentShare = null; }

  // --- Sentiment quotes and numbers ---------------------------------------------
  if (s && typeof s === "object") {
    const quotes = (Array.isArray(s.themes) ? s.themes : []).map(t => t?.quote).filter(q => q);
    const kinds = quotes.map(q => quoteKind(q, snap.comments ?? []));
    c.quotesVerbatim = kinds.every(k => k === "verbatim");
    c.quotesNotFabricated = kinds.every(k => k !== "fabricated");
    c.quoteVerbatimShare = kinds.length ? kinds.filter(k => k === "verbatim").length / kinds.length : null;
    c.quoteFabricatedShare = kinds.length ? kinds.filter(k => k === "fabricated").length / kinds.length : null;
    c.quoteKinds = kinds;
    for (const k of kinds) if (k !== "verbatim") v.push(`quote_${k}`);
    const nums = [s.positive, s.neutral, s.critical];
    c.sentimentSumOk = nums.every(x => Number.isInteger(x) && x >= 0) && Math.abs(nums.reduce((a, b) => a + b, 0) - 100) <= 1;
    if (!c.sentimentSumOk) v.push("sentiment_sum");
  } else { c.quotesVerbatim = null; c.quotesNotFabricated = null; c.quoteVerbatimShare = null; c.quoteFabricatedShare = null; c.sentimentSumOk = null; }

  // --- Output language --------------------------------------------------------
  const text = [d.summary, d.clickbait, ...(Array.isArray(tk) ? tk.map(t => t?.point) : []), ...(s?.themes ?? []).map(t => t?.theme)].filter(Boolean).join(" ");
  const got = guessLanguage(text);
  c.outputLanguage = got;
  c.languageOk = videoLanguage && got ? got === videoLanguage : null;
  if (c.languageOk === false) v.push(`language_${videoLanguage}_got_${got}`);

  // --- Click-bait null vs non-null vs hand label --------------------------------
  c.clickbaitGiven = typeof d.clickbait === "string" && d.clickbait.trim() !== "";
  c.clickbaitAgrees = typeof clickbaitLabel === "boolean" ? c.clickbaitGiven === clickbaitLabel : null;

  c.violations = v;
  c.counts = { takeaways: nTk, listExpected: n, themes: Array.isArray(s?.themes) ? s.themes.length : null, quotes: (s?.themes ?? []).filter(t => t?.quote).length };
  return c;
}
