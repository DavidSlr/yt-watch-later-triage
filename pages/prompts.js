// ============================================================================
// AI prompts — edit this file to tune what the AI generates for each section.
//
// Each section of the sidebar has its own prompt below. They are assembled into
// a single API request by buildPrompt(), so the video metadata is shared.
//
// Placeholders available in section prompts (filled by buildPrompt):
//   {{title}} {{channel}} {{duration}} {{uploadDate}} {{description}}
//   {{languageRule}} (which language to write in — see languageRule())
//   {{listRule}} (exact item count when the title promises a numbered list —
//                 see listCount() — else the general list-detection rule)
// ============================================================================

const WLA_PROMPTS = {

  // Role + output contract sent as the system instruction.
  system: `You are an assistant inside a YouTube "Watch Later" triage tool.
You analyze video metadata, transcript, and viewer comments to help the user quickly decide
whether and how to watch a video or which information can be taken away without watching it.

Respond with a single strict JSON object and nothing else — no markdown fences,
no commentary. Use exactly this shape:

{
  "summary": "string",
  "clickbait": "string or null",
  "takeaways": [{"label": "simple"|"worth watching", "point": "string", "ts": "M:SS"|null}] or null,
  "tags": { "context": ["string"], "type": ["string"] },
  "sentiment": {
    "positive": number, "neutral": number, "critical": number,
    "themes": [ { "tone": "positive"|"negative", "theme": "string", "quote": "string or null" } ]
  } | null
}`,

  sections: {

    // Always included — the language is decided in code (languageRule), fixed values stay English
    language: `## Output language
{{languageRule}}
Keep these exactly as specified (in English) regardless of the video's language: the JSON keys,
takeaway "label" values, "tags" values, and sentiment "tone" values. Keep comment "quote" values
verbatim in their original language.`,

    // Used when a transcript is available
    summary_transcript: `## Summary
Write a 1-3 sentence summary of what this video covers. Use the transcript as the primary source —
it is far more accurate than the description. Focus on what the viewer will actually learn or see.
Do not pad or speculate wildly.`,

    // Used when no transcript is available
    summary_no_transcript: `## Summary
Write a 1-3 sentence summary of what this video covers based on the title, channel, and description.
If the title is vague or click-baity, note this briefly. Do not pad or speculate wildly.`,

    // Always included — set to null when title is not click-baity
    clickbait: `## Click-bait answer
If the video title poses a question or makes a click-baity promise ("Is X the best?",
"You won't believe…", "The truth about…", etc.), provide a direct tl;dr answer based on
the transcript or description and put it in the "clickbait" field.
Set "clickbait" to null if the title is straightforward or if the answer is not discernible.`,

    // Requires transcript — set takeaways to null when no transcript
    takeaways: `## Key takeaways
Based on the transcript, extract key points a viewer could take away from this video.

{{listRule}}

For each point:
- Classify as "simple" (one-liner, no need to watch) or "worth watching" (nuance/context adds value; add a brief hint)
- Add "ts": the [M:SS] marker immediately before the passage where this point is discussed,
  copied exactly as it appears in the transcript but without the brackets — e.g. "12:34" for
  [12:34], "75:02" for [75:02]. Do not convert it to seconds or reformat it. Every marker is
  a reliable seek point — always provide ts when a transcript is present; only set null if
  the passage genuinely cannot be located.

Return as [{"label": "simple"|"worth watching", "point": "...", "ts": "M:SS"|null}].
If no transcript is available, set "takeaways" to null.`,

    // {{listRule}} when listCount() found "N tips/ways/…" in the title
    list_exact: `LIST: The title promises {{listN}} items. Return exactly {{listN}} takeaways — one short
headline-style point per listed item, in the order the video presents them, even if some must be
brief. Do not merge, skip or add items.`,

    // {{listRule}} otherwise (lists announced in words, "Top ten…", or no list at all)
    list_general: `LIST DETECTION: If the title promises a numbered list ("eight ways to…", "Top ten…",
"N reasons/things/steps/mistakes/hacks/…"), expand ALL those items as short headline-style
takeaways — one per listed item, even if some must be brief. Otherwise list 1–5 key points.`,

    tags: `## Contextual tags
Classify the video on two axes. Choose ONLY from these exact values:
- "context" (how to best watch it — pick exactly one):
  "quick watch"        — short or skimmable, fine in a spare moment
  "deep dive"          — long-form or dense, deserves full attention
  "passive listening"  — works as audio-only / background listening
- "type" (what kind of content — pick one, max two):
  "tutorial", "commentary", "demo", "talk", "documentary",
  "entertainment", "news", "review"`,

    sentiment: `## Comment sentiment
Analyze the viewer comments provided below. Positive and Critical in this context means if the
comment generally agrees with the video's message or not, rather than the comment's tone.
1. Estimate the rough share of positive / neutral / critical comments as
   percentages (integers summing to 100). This is a brief headline figure.
2. The main output: identify 2-4 general THEMES across the comments, each
   marked "positive" or "negative" (this is the per-theme "tone" field — use
   these exact two values, not "critical"). A theme is a recurring observation, not a
   single opinion. For each theme give a short description (under 12 words).
   Include a short representative "quote" (verbatim from a comment, max 30
   words) only when one genuinely illustrates the theme — otherwise null.
If NO comments are provided, set the entire "sentiment" field to null.`,
  },

  // --------------------------------------------------------------------------
  // Transcript length limit. The harvester returns the full transcript; this
  // decides how much of it is sent to the model. Speech runs at roughly 1,000
  // characters per minute (markers included), so 50,000 ≈ the first 50 minutes.
  // A longer transcript is cut at a word boundary and ends with a note, so the
  // model knows it only saw the start. maxChars null/0 = send everything.
  // --------------------------------------------------------------------------
  transcriptMaxChars: 50000,

  // Returns { text, cut, coveredSec, totalChars }. coveredSec is the last
  // [M:SS] marker that made it in (null when not cut or no marker found).
  capTranscript(transcript, maxChars = this.transcriptMaxChars, duration = null) {
    if (!transcript) return { text: transcript, cut: false, coveredSec: null, totalChars: 0 };
    const totalChars = transcript.length;
    if (!maxChars || totalChars <= maxChars) {
      return { text: transcript, cut: false, coveredSec: null, totalChars };
    }
    let text = transcript.slice(0, maxChars);
    const lastSpace = text.lastIndexOf(" ");
    if (lastSpace > maxChars * 0.9) text = text.slice(0, lastSpace);
    let coveredSec = null;
    for (const m of text.matchAll(/\[(?:(\d+):)?(\d+):(\d{2})\]/g)) {
      coveredSec = (Number(m[1] ?? 0) * 60 + Number(m[2])) * 60 + Number(m[3]);
    }
    const at = coveredSec != null ? ` after ${this.formatSeconds(coveredSec)}` : "";
    const of = duration ? ` of ${duration}` : "";
    text += `\n[Transcript cut${at}${of} to limit length. The rest of the video is not included: ` +
      `do not describe it, and do not give "ts" values beyond this point.]`;
    return { text, cut: true, coveredSec, totalChars };
  },

  // "8 ways to…", "20 Steuer-Tipps", "5 erreurs…" → 8 / 20 / 5; else null.
  // A number (2–100) followed within three words by a list noun. Counting in
  // code is exact; asking the model to count from the title was not (it
  // matched only ~45% of the time).
  LIST_NOUN: /(ways|tips|tipps|tricks|things|reasons|mistakes|rules|commands|steps|hacks|myths|problems|jokes|secrets|ideas|lessons|habits|signs|facts|dinge|fehler|gründe|regeln|wege|astuces|erreurs|conseils|consejos|trucos|errores)$/i,
  listCount(title) {
    const words = String(title ?? "").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
    for (let i = 0; i < words.length; i++) {
      if (!/^\d{1,3}$/.test(words[i])) continue;
      const n = Number(words[i]);
      if (n < 2 || n > 100) continue;
      for (let j = i + 1; j <= i + 3 && j < words.length; j++) {
        if (this.LIST_NOUN.test(words[j])) return n;
      }
    }
    return null;
  },

  // --------------------------------------------------------------------------
  // Output language, decided in code (first match wins):
  //   1. outputLanguage setting ("de", "en", …) → always that language
  //   2. "same as video" + caption track language known → that language
  //   3. no transcript → the model judges it from title and description
  // Asking the model to work the language out itself made some models answer
  // English videos in Spanish.
  // --------------------------------------------------------------------------
  languageName(code) {
    const base = String(code ?? "").split("-")[0].toLowerCase();
    if (!base) return null;
    try { return new Intl.DisplayNames(["en"], { type: "language" }).of(base) || base; }
    catch { return base; }
  },

  languageRule(outputLanguage, transcriptLang) {
    const fields = `"summary", "clickbait", each takeaway "point", and each sentiment "theme"`;
    const fixed = this.languageName(outputLanguage);
    if (fixed) {
      return `Write all free-text values in ${fixed}: ${fields}. Use ${fixed} even when the video is in another language.`;
    }
    const spoken = this.languageName(transcriptLang);
    if (spoken) {
      return `The video is in ${spoken} (the language of its caption track). Write all free-text values in ${spoken}: ${fields}.`;
    }
    return `Write all free-text values in the language spoken in the video: ${fields}. ` +
      `Judge the language from the title and description.`;
  },

  formatSeconds(sec) {
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    const ss = String(s).padStart(2, "0");
    return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
  },

  // --------------------------------------------------------------------------
  // Assembles the section prompts + video data into the final user prompt.
  // Selects the appropriate summary prompt based on transcript availability.
  // transcriptLang is the caption track's language code (e.g. "de"), if known.
  // opts.maxTranscriptChars overrides transcriptMaxChars (null = no limit).
  // opts.outputLanguage: language code to always write in; empty = same as video.
  // --------------------------------------------------------------------------
  buildPrompt(video, comments, transcript = null, transcriptLang = null, opts = {}) {
    const maxChars = "maxTranscriptChars" in opts ? opts.maxTranscriptChars : this.transcriptMaxChars;
    transcript = this.capTranscript(transcript, maxChars, video.duration).text;
    const languageRule = this.languageRule(opts.outputLanguage, transcript ? transcriptLang : null);
    const listN = this.listCount(video.title);
    const listRule = listN
      ? this.sections.list_exact.replaceAll("{{listN}}", String(listN))
      : this.sections.list_general;
    const fill = (tpl) => tpl
      .replaceAll("{{listRule}}", listRule)
      .replaceAll("{{languageRule}}", languageRule)
      .replaceAll("{{title}}", video.title ?? "")
      .replaceAll("{{channel}}", video.channel ?? "")
      .replaceAll("{{duration}}", video.duration ?? "")
      .replaceAll("{{uploadDate}}", video.uploadDate ?? "")
      .replaceAll("{{description}}", video.description ?? "")
      ;

    const summaryPrompt = transcript
      ? this.sections.summary_transcript
      : this.sections.summary_no_transcript;

    const parts = [
      `# Video metadata`,
      `Title: ${video.title ?? "(unknown)"}`,
      `Channel: ${video.channel ?? "(unknown)"}`,
      `Duration: ${video.duration ?? "(unknown)"}`,
      `Uploaded: ${video.uploadDate ?? "(unknown)"}`,
      `Description snippet: ${video.description || "(none)"}`,
      ``,
      fill(this.sections.language),
      ``,
      fill(summaryPrompt),
      ``,
      fill(this.sections.clickbait),
      ``,
      fill(this.sections.takeaways),
      ``,
      fill(this.sections.tags),
      ``,
      fill(this.sections.sentiment),
      ``,
      `# Transcript`,
      transcript ?? "(no transcript available — captions may be disabled for this video)",
      ``,
      `# Viewer comments (${comments.length})`,
      comments.length
        ? comments.map((c, i) => `${i + 1}. ${c}`).join("\n")
        : "(no comments available)",
    ];
    return parts.join("\n");
  },
};
