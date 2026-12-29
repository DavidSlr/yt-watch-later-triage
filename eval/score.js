// Deterministic scorer. Reads eval/data/runs/<modelKey>/*.json plus the frozen
// snapshots and writes eval/results/<modelKey>.json: per-case check flags and
// numbers (no model text, no transcript or comment text) and per-model
// aggregates. Safe to commit.
//
// Usage: node eval/score.js [modelKey ...]   (default: every model with runs)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkCase, HARD_CHECKS } from "./lib/checks.js";
import { PROMPT_VERSION, WLA_PROMPTS } from "./lib/shipped.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNS = path.join(HERE, "data", "runs");
const SNAP = path.join(HERE, "data", "snapshots");
const RESULTS = path.join(HERE, "results");
fs.mkdirSync(RESULTS, { recursive: true });

const models = JSON.parse(fs.readFileSync(path.join(HERE, "models.json"), "utf8")).models;
const labels = JSON.parse(fs.readFileSync(path.join(HERE, "labels.json"), "utf8"));
const prices = JSON.parse(fs.readFileSync(path.join(HERE, "prices.json"), "utf8"));

let keys = process.argv.slice(2);
// Repeat runs live in runs/<modelKey>__repN and are scored like their model.
const baseKey = (k) => k.replace(/__rep\d+$/, "");
if (!keys.length) keys = fs.existsSync(RUNS) ? fs.readdirSync(RUNS).filter(k => models[baseKey(k)]) : [];

const snapCache = new Map();
// The checks see the transcript as the model saw it: cut by the shipped
// WLA_PROMPTS.capTranscript (default limit), including the cut note.
function snapshot(caseId) {
  if (!snapCache.has(caseId)) {
    const s = JSON.parse(fs.readFileSync(path.join(SNAP, `${caseId}.json`), "utf8"));
    const cap = WLA_PROMPTS.capTranscript(s.transcript, WLA_PROMPTS.transcriptMaxChars, s.video?.duration);
    s.fullTranscriptChars = cap.totalChars;
    s.transcript = cap.text;
    s.transcriptCut = cap.cut ? { coveredSec: cap.coveredSec } : null;
    snapCache.set(caseId, s);
  }
  return snapCache.get(caseId);
}
// Language truth: transcript track language; __notx variants inherit it from the source.
function videoLanguage(caseId) {
  const s = snapshot(caseId.replace(/__notx$/, ""));
  return (s.transcriptLang ?? "").split("-")[0] || null;
}

// Cost from tokens x list price (never from subscription runs). OpenRouter
// models use OpenRouter's reported per-request cost (exact, includes routing).
// claude -p wraps the prompt in a small fixed harness (~400 input tokens measured
// with a near-empty prompt and empty config); the extension calls the API
// directly, so that overhead is taken off before pricing.
const CLI_OVERHEAD_INPUT_TOKENS = 400;
function costUsd(rec, cfg) {
  if (cfg.priceKey === "openrouter") return rec.providerCostUsd ?? null;
  const p = prices.models[cfg.priceKey];
  if (!p || rec.usage?.inputTokens == null) return null;
  const input = cfg.provider === "claude-cli" ? Math.max(0, rec.usage.inputTokens - CLI_OVERHEAD_INPUT_TOKENS) : rec.usage.inputTokens;
  return (input * p.inputPerMTok + rec.usage.outputTokens * p.outputPerMTok) / 1e6;
}

const mean = (xs) => { const v = xs.filter(x => typeof x === "number" && !Number.isNaN(x)); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
const rate = (xs) => { const v = xs.filter(x => typeof x === "boolean"); return v.length ? v.filter(Boolean).length / v.length : null; };
const pct = (xs, p) => { const v = xs.filter(x => typeof x === "number").sort((a, b) => a - b); return v.length ? v[Math.min(v.length - 1, Math.floor(p * v.length))] : null; };

for (const key of keys) {
  const rep = key.match(/__rep(\d+)$/)?.[1] ?? null;
  const cfg = rep ? { ...models[baseKey(key)], label: `${models[baseKey(key)].label} (repeat ${rep})` } : models[key];
  const dir = path.join(RUNS, key);
  const cases = [];
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith(".json")).sort()) {
    const rec = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    const snap = snapshot(rec.caseId);
    const label = labels.clickbait.labels[rec.caseId.replace(/__notx$/, "")];
    const checks = rec.transportError ? null : checkCase(rec, snap, { videoLanguage: videoLanguage(rec.caseId), clickbaitLabel: label });
    cases.push({
      caseId: rec.caseId,
      bucket: snap.bucket,
      transportError: rec.transportError ? rec.transportError.slice(0, 160) : null,
      attempts: rec.attempts,
      firstTrySuccess: !rec.transportError && (rec.attempts ?? 1) === 1,
      transcriptCut: !!snap.transcriptCut,
      latencyMs: rec.latencyMs ?? null,
      inputTokens: rec.usage?.inputTokens ?? null,
      outputTokens: rec.usage?.outputTokens ?? null,
      reasoningTokens: rec.usage?.reasoningTokens ?? null,
      costUsd: rec.transportError ? null : costUsd(rec, cfg),
      servedBy: rec.servedBy ?? null,
      promptVersion: rec.promptVersion,
      checks,
    });
  }

  const scored = cases.filter(c => c.checks);
  const C = (name) => scored.map(c => c.checks[name]);
  const hardPass = scored.map(c => HARD_CHECKS.every(h => c.checks[h] !== false));
  const costs = cases.map(c => c.costUsd);
  const costPer100 = mean(costs) != null ? mean(costs) * 100 : null;
  const passRate = scored.length ? hardPass.filter(Boolean).length / cases.length : 0;

  const summary = {
    modelKey: key,
    repeatOf: rep ? baseKey(key) : null,
    label: cfg.label,
    provider: cfg.provider,
    model: cfg.model,
    cases: cases.length,
    transportFailures: cases.filter(c => c.transportError).length,
    retriedCases: cases.filter(c => (c.attempts ?? 1) > 1).length,
    firstTrySuccessRate: rate(cases.map(c => c.firstTrySuccess)),
    promptVersions: [...new Set(cases.map(c => JSON.stringify(c.promptVersion)))].map(s => JSON.parse(s)),
    checks: {
      jsonFirstTry: rate(C("jsonFirstTry")),
      neededFenceStrip: rate(C("neededFenceStrip")),
      parseOk: rate(C("parseOk")),
      schemaOk: rate(C("schemaOk")),
      listExact: rate(C("listExact")),
      listWithin10pct: rate(C("listWithin10pct")),
      tsInRange: rate(C("tsInRange")),
      tsPresent: rate(C("tsPresent")),
      tsMonotonic: rate(C("tsMonotonic")),
      tsOnMarkerShare: mean(C("tsOnMarkerShare")),
      tsRelevantShare: mean(C("tsRelevantShare")),
      quotesVerbatim: rate(C("quotesVerbatim")),
      quoteVerbatimShare: mean(C("quoteVerbatimShare")),
      quotesNotFabricated: rate(C("quotesNotFabricated")),
      quoteFabricatedShare: mean(C("quoteFabricatedShare")),
      tsReadAsMSS: mean(C("tsReadAsMSSShare")),
      tsBeyondSentShare: mean(C("tsBeyondSentShare")),
      sentimentSumOk: rate(C("sentimentSumOk")),
      languageOk: rate(C("languageOk")),
      clickbaitAgrees: rate(C("clickbaitAgrees")),
    },
    hardChecks: HARD_CHECKS,
    hardPassRate: passRate,
    latencyMs: { mean: mean(cases.map(c => c.latencyMs)), p50: pct(cases.map(c => c.latencyMs), 0.5), p90: pct(cases.map(c => c.latencyMs), 0.9) },
    tokens: { inputMean: mean(cases.map(c => c.inputTokens)), outputMean: mean(cases.map(c => c.outputTokens)), reasoningMean: mean(cases.map(c => c.reasoningTokens)) },
    costPer100Videos: costPer100,
    costPerGoodAnalysis: costPer100 != null && passRate > 0 ? costPer100 / 100 / passRate : null,
    costSource: cfg.priceKey === "openrouter" ? "OpenRouter reported cost" : `tokens x list price (${prices.priceDate})`,
    violations: Object.entries(scored.flatMap(c => c.checks.violations).reduce((m, v) => (m[v] = (m[v] ?? 0) + 1, m), {})).sort((a, b) => b[1] - a[1]),
  };
  fs.writeFileSync(path.join(RESULTS, `${key}.json`), JSON.stringify({ summary, cases }, null, 1));
  console.log(`${key}: ${cases.length} cases, hard pass ${(passRate * 100).toFixed(0)}%`);
}
