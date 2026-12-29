// Composite quality score (0-100): 70% hard-check pass rate, 30% accuracy from the judge
// (faithfulness, 1-5 rescaled to 0-1). Left out on purpose: the judge's coverage score and the
// readability judge, because the first rewarded length and the second did not match the human picks.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const RES = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "results");
const read = (f) => JSON.parse(fs.readFileSync(path.join(RES, f), "utf8"));
export const WEIGHTS = { hardChecks: 0.7, faithfulness: 0.3 };
export const SHORT = {
  "claude-sonnet-5.5-cli": "Sonnet 5.5", "claude-haiku-5.5-cli": "Haiku 5.5, no output limit", "claude-haiku-5.5-or": "Haiku 5.5, default thinking",
  "claude-haiku-5.5-or-low": "Haiku 5.5, low thinking", "claude-haiku-5.5-or-off": "Haiku 5.5, thinking off", "claude-haiku-4.5-cli": "Haiku 4.5",
  "gemini-2.5-flash": "Gemini 2.5 Flash", "gemini-3.1-flash-lite": "Gemini 3.1 Flash-Lite", "gemini-3.5-flash-lite": "Gemini 3.5 Flash-Lite", "gemini-3.8-flash-or": "Gemini 3.8 Flash",
  "mistral-5-flash": "Mistral 5 Flash", "deepseek-v4.1-flash": "DeepSeek V4.1 Flash", "glm-5.3-flash": "GLM 5.3 Flash", "qwen4-35b-a3b": "Qwen4 35B",
};
// 95% Wilson interval for k of n.
export function wilson(k, n) {
  const z = 1.96, p = k / n, d = 1 + z * z / n, c = (p + z * z / (2 * n)) / d, h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
  return [c - h, c + h];
}
export const passed = (r, id) => { const c = r.cases.find(x => x.caseId === id); return !!c?.checks && r.summary.hardChecks.every(h => c.checks[h] !== false); };
// Exact sign test on the cases where only one of two models passes.
export function compare(a, b) {
  let x = 0, y = 0;
  for (const { caseId } of a.cases) { const p = passed(a, caseId), q = passed(b, caseId); if (p && !q) x++; if (q && !p) y++; }
  const n = x + y; let p = 0, C = 1;
  for (let i = 0; i <= Math.min(x, y); i++) { p += C; C = C * (n - i) / (i + 1); }
  return { onlyA: x, onlyB: y, p: n ? Math.min(1, 2 * p / 2 ** n) : 1 };
}
export function loadScored() {
  const judge = read("judge-opus.json").perModel;
  const rows = fs.readdirSync(RES).filter(f => f.endsWith(".json")).map(read).filter(r => r.summary && !r.summary.repeatOf).map(r => {
    const m = r.summary, faith = judge[m.modelKey]?.faithfulness;
    const score = (w) => 100 * (w * m.hardPassRate + (1 - w) * (faith - 1) / 4);
    return { r, key: m.modelKey, name: SHORT[m.modelKey] ?? m.label, m, faith, cost: m.costPer100Videos, score: score(WEIGHTS.hardChecks), at50: score(0.5), at90: score(0.9), ci: wilson(Math.round(m.hardPassRate * m.cases), m.cases) };
  }).sort((a, b) => b.score - a.score);
  for (const x of rows) x.pareto = !rows.some(y => y !== x && y.cost <= x.cost && y.score >= x.score);
  return rows;
}
