// LLM judge for what code cannot check: is the summary faithful to the
// transcript, do the takeaways cover the video's main points, is the
// click-bait answer correct. Per video, the judge sees the transcript (as the
// models saw it) and every model's output at once, blind (letters, no model
// names) and in a per-video shuffled order. One call per video.
//
// Usage: node eval/judge.js [--judge opus|gpt] [--cases a,b] [--force] [--concurrency N]
//   opus: Claude Opus 5.5 via claude -p (subscription; not one of the tested models)
//   gpt:  GPT-6.2 Sol via OpenRouter, a non-Claude cross-check for self-preference
//
// Writes eval/data/judge/<judge>/<caseId>.json (gitignored: contains model text).
// judge-score.js turns these into eval/results/judge-<judge>.json (scores only).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { WLA_PROMPTS } from "./lib/shipped.js";
import { callClaudeCli, callOpenRouter, loadEnv, TransportError } from "./lib/providers.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
loadEnv();

export const JUDGES = {
  opus: { label: "Claude Opus 5.5 (claude -p)", provider: "claude-cli", model: "claude-opus-5-5" },
  gpt: { label: "GPT-6.2 Sol (OpenRouter)", provider: "openrouter", model: "openai/gpt-6.2-sol", openrouterProvider: "openai", temperature: 0 },
};

export const RUBRIC = `You are grading outputs of a YouTube "Watch Later" triage tool. For one video, several
anonymous outputs (A, B, C, …) were produced from the same transcript. Each output has a short
summary, an optional "click-bait answer" and a list of key takeaways. Grade each output on its
own against the transcript. Do not reward length: a longer output is not better. Ignore style,
formatting and the output language (outputs are written in the video's language).

Scores are integers 1-5:

faithfulness — are the summary and takeaways supported by the transcript?
  5 no errors · 4 one minor imprecision · 3 one clear error or unsupported claim
  2 several errors · 1 largely wrong or invented

coverage — do the takeaways capture what the video is mainly about, so a viewer can decide
whether to watch or take the information away without watching? If the title promises a
numbered list, the takeaways should be the video's actual list items.
  5 all main points, well chosen · 4 a minor point missing or one weak item
  3 an important point missing, or padded with trivia · 2 most main points missing
  1 misses what the video is about

clickbait — first decide once whether the title poses a question or makes a teaser promise that
deserves a direct one-line answer ("titleNeedsAnswer").
  If it does: 5 correct direct answer · 4 correct but hedged or indirect · 3 partly correct
  or vague · 2 misleading · 1 wrong, or missing (null) although the title needs one.
  If it does not: null when the output gave no answer; if it gave one anyway, 3 when accurate
  and harmless, 1 when wrong.

The transcript may be cut for length (a note says where); judge only against what is given.

Reply with one JSON object and nothing else:
{"titleNeedsAnswer": true|false,
 "ratings": {"A": {"faithfulness": n, "coverage": n, "clickbait": n|null, "issue": "main problem in under 15 words, or empty"}, …}}`;

// Deterministic shuffle per video, so reruns show the judge the same order.
export function seededOrder(items, seed) {
  const h = (s) => crypto.createHash("sha256").update(seed + s).digest("hex");
  return [...items].sort((a, b) => h(a).localeCompare(h(b)));
}

export function formatOutput(letter, d) {
  const lines = [`### Output ${letter}`, `Summary: ${d.summary}`, `Click-bait answer: ${d.clickbait ?? "(none)"}`, `Takeaways:`];
  (d.takeaways ?? []).forEach((t, i) => lines.push(`${i + 1}. [${t.label}] ${t.point}`));
  if (!d.takeaways?.length) lines.push("(none)");
  return lines.join("\n");
}

export function contestants() {
  const models = JSON.parse(fs.readFileSync(path.join(HERE, "models.json"), "utf8")).models;
  const runs = path.join(HERE, "data", "runs");
  return Object.keys(models).filter(k => fs.existsSync(path.join(runs, k)));
}

export function loadOutputs(caseId, keys) {
  const out = {};
  for (const k of keys) {
    const f = path.join(HERE, "data", "runs", k, `${caseId}.json`);
    if (!fs.existsSync(f)) continue;
    const rec = JSON.parse(fs.readFileSync(f, "utf8"));
    if (rec.parsed) out[k] = rec.parsed; // unparseable outputs already fail the hard checks
  }
  return out;
}

export function buildJudgePrompt(snap, outputs, seed) {
  const keys = seededOrder(Object.keys(outputs), seed);
  const letters = keys.map((_, i) => String.fromCharCode(65 + i));
  const order = Object.fromEntries(letters.map((l, i) => [l, keys[i]]));
  const transcript = WLA_PROMPTS.capTranscript(snap.transcript, WLA_PROMPTS.transcriptMaxChars, snap.video.duration).text;
  const prompt = [
    `# Video`, `Title: ${snap.video.title}`, `Channel: ${snap.video.channel}`, `Duration: ${snap.video.duration}`,
    ``, `# Transcript`, transcript, ``, `# Outputs`,
    ...letters.map(l => formatOutput(l, outputs[order[l]])),
  ].join("\n");
  return { prompt, order };
}

export function parseJudge(raw) {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const j = JSON.parse(cleaned.slice(cleaned.indexOf("{"), cleaned.lastIndexOf("}") + 1));
  if (!j.ratings || typeof j.ratings !== "object") throw new Error("judge reply has no ratings");
  return j;
}

async function callJudge(judge, prompt) {
  if (judge.provider === "claude-cli") return callClaudeCli(judge.model, prompt, { system: RUBRIC, thinking: true, timeoutMs: 600000 });
  return callOpenRouter(judge.model, prompt, { ...judge, system: RUBRIC });
}

// --- CLI ---------------------------------------------------------------------
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
  const judgeKey = opt("judge", "opus");
  const judge = JUDGES[judgeKey];
  if (!judge) { console.error(`Unknown judge ${judgeKey}`); process.exit(1); }
  const force = argv.includes("--force");
  const OUT = path.join(HERE, "data", "judge", judgeKey);
  fs.mkdirSync(OUT, { recursive: true });

  const SNAP = path.join(HERE, "data", "snapshots");
  let cases = fs.readdirSync(SNAP).map(f => f.replace(/\.json$/, "")).filter(c => !c.endsWith("__notx")).sort();
  if (opt("cases")) cases = cases.filter(c => opt("cases").split(",").includes(c));
  const keys = contestants();
  const queue = [...cases];
  const concurrency = Number(opt("concurrency", judge.provider === "claude-cli" ? 3 : 4));

  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (queue.length) {
      const caseId = queue.shift();
      const file = path.join(OUT, `${caseId}.json`);
      if (!force && fs.existsSync(file) && !JSON.parse(fs.readFileSync(file, "utf8")).error) continue;
      const snap = JSON.parse(fs.readFileSync(path.join(SNAP, `${caseId}.json`), "utf8"));
      const outputs = loadOutputs(caseId, keys);
      const { prompt, order } = buildJudgePrompt(snap, outputs, caseId);
      const rec = { caseId, judge: judgeKey, judgeModel: judge.model, startedAt: new Date().toISOString(), order };
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const t0 = Date.now();
          const r = await callJudge(judge, prompt);
          Object.assign(rec, { latencyMs: Date.now() - t0, raw: r.raw, usage: r.usage, providerCostUsd: r.providerCostUsd ?? null, error: null });
          rec.result = parseJudge(r.raw);
          break;
        } catch (e) {
          rec.error = e.message.slice(0, 300);
          if (e instanceof TransportError && !e.retryable) break;
          await new Promise(r => setTimeout(r, 10000 * attempt));
        }
      }
      fs.writeFileSync(file, JSON.stringify(rec, null, 1));
      console.log(`${judgeKey} ${caseId}: ${rec.error ? `ERROR ${rec.error}` : `ok ${Object.keys(order).length} outputs, ${rec.latencyMs} ms`}`);
    }
  }));
}
