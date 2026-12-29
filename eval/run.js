// Runs one model over all frozen cases and stores one raw result per case.
//
// Usage: node eval/run.js <modelKey> [--cases id,id] [--limit N] [--concurrency N] [--force] [--rep N]
//   --rep N  a repeat run of the same model, stored apart (runs/<modelKey>__repN) to measure
//            run-to-run variation
//
// Output: eval/data/runs/<modelKey>/<caseId>.json (gitignored: contains model
// text quoting third-party comments). score.js aggregates these.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WLA_PROMPTS, WLA_AI, PROMPT_VERSION } from "./lib/shipped.js";
import { callModel, loadEnv } from "./lib/providers.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
loadEnv();

const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; };
const modelKey = argv[0];
const models = JSON.parse(fs.readFileSync(path.join(HERE, "models.json"), "utf8")).models;
const cfg = models[modelKey];
if (!cfg) { console.error(`Unknown model key "${modelKey}". Known: ${Object.keys(models).join(", ")}`); process.exit(1); }

const SNAP = path.join(HERE, "data", "snapshots");
const OUT = path.join(HERE, "data", "runs", opt("rep") ? `${modelKey}__rep${opt("rep")}` : modelKey);
fs.mkdirSync(OUT, { recursive: true });

let cases = fs.readdirSync(SNAP).filter(f => f.endsWith(".json")).map(f => f.replace(/\.json$/, "")).sort();
if (opt("cases")) cases = cases.filter(c => opt("cases").split(",").includes(c));
if (opt("limit")) cases = cases.slice(0, Number(opt("limit")));
const force = argv.includes("--force");
const concurrency = Number(opt("concurrency", cfg.concurrency ?? 3));

const MAX_ATTEMPTS = 5;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function runCase(caseId) {
  const file = path.join(OUT, `${caseId}.json`);
  if (!force && fs.existsSync(file)) {
    const prev = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!prev.transportError) return "cached";
  }
  const snap = JSON.parse(fs.readFileSync(path.join(SNAP, `${caseId}.json`), "utf8"));
  // Exactly what watchlater.js sends.
  const prompt = WLA_PROMPTS.buildPrompt(snap.video, snap.comments, snap.transcript, snap.transcriptLang);

  const rec = { caseId, modelKey, config: cfg, promptVersion: PROMPT_VERSION, startedAt: new Date().toISOString(), attempts: 0, retryErrors: [] };
  let res;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    rec.attempts = attempt;
    const t0 = Date.now();
    try {
      res = await callModel(cfg, prompt);
      rec.latencyMs = Date.now() - t0;
      break;
    } catch (e) {
      rec.retryErrors.push(e.message.slice(0, 300));
      if (!e.retryable || attempt === MAX_ATTEMPTS) { rec.transportError = e.message; break; }
      await sleep(5000 * 2 ** (attempt - 1)); // 5, 10, 20, 40 s
    }
  }
  if (res) {
    Object.assign(rec, { raw: res.raw, usage: res.usage, providerCostUsd: res.providerCostUsd ?? null, servedBy: res.servedBy ?? null, meta: res.meta ?? {}, modelFailure: res.failure ?? null });
    // The shipped parser: same fence stripping and validation as the extension.
    try { rec.parsed = WLA_AI.parseAnalysis(res.raw); }
    catch (e) { rec.parseError = e.message.slice(0, 300); }
  }
  fs.writeFileSync(file, JSON.stringify(rec, null, 1));
  return rec.transportError ? `TRANSPORT: ${rec.transportError.slice(0, 120)}` : rec.parseError ? `PARSE: ${rec.parseError.slice(0, 80)}` : `ok ${rec.latencyMs}ms in=${rec.usage?.inputTokens} out=${rec.usage?.outputTokens}`;
}

const queue = [...cases];
let fatal = null;
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (queue.length && !fatal) {
    const c = queue.shift();
    const status = await runCase(c);
    console.log(`${modelKey} ${c}: ${status}`);
    if (/is not set|authenticate|login/i.test(status)) fatal = status;
  }
}));
if (fatal) { console.error(`Stopped: ${fatal}`); process.exit(2); }
