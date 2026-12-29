// How much does an output repeat itself across summary, click-bait answer and
// takeaways? Code-only: share of content words in one section that already
// appeared in another (first 5 letters, so inflected forms match).
// Usage: node eval/redundancy.js [runKey…]   -> eval/results/redundancy.json
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadOutputs } from "./judge.js";
const HERE = path.dirname(fileURLToPath(import.meta.url));

const stems = (s) => new Set((String(s ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(w => w.length > 4 || /\d/.test(w)).map(w => w.slice(0, 5)));
const share = (a, b) => { const A = stems(a), B = stems(b); return A.size ? [...A].filter(w => B.has(w)).length / A.size : null; };
export function redundancy(d) {
  const points = (d.takeaways ?? []).map(t => t.point);
  return {
    clickbaitInRest: d.clickbait ? share(d.clickbait, [d.summary, ...points].join(" ")) : null,
    clickbaitInSummary: d.clickbait ? share(d.clickbait, d.summary) : null,
    summaryInTakeaways: points.length ? share(d.summary, points.join(" ")) : null,
    words: [d.summary, d.clickbait, ...points].join(" ").split(/\s+/).filter(Boolean).length,
    clickbaitGiven: d.clickbait ? 1 : 0,
  };
}
export const mean = (xs) => { const v = xs.filter(x => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
export const summarize = (rows) => Object.fromEntries(["clickbaitInRest", "clickbaitInSummary", "summaryInTakeaways", "words", "clickbaitGiven"].map(k => [k, mean(rows.map(r => r[k]))]));

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Keys on the command line may also name repeat folders, e.g. mistral-5-flash__rep2.
  const keys = process.argv.length > 2 ? process.argv.slice(2)
    : Object.keys(JSON.parse(fs.readFileSync(path.join(HERE, "models.json"), "utf8")).models);
  const ids = fs.readdirSync(path.join(HERE, "data", "snapshots")).filter(f => !f.includes("__notx")).map(f => f.replace(".json", ""));
  const by = Object.fromEntries(keys.map(k => [k, []]));
  for (const id of ids) { const o = loadOutputs(id, keys); for (const k of keys) if (o[k]) by[k].push(redundancy(o[k])); }
  const out = Object.fromEntries(keys.filter(k => by[k].length).map(k => [k, { n: by[k].length, ...summarize(by[k]) }]));
  if (process.argv.length <= 2) fs.writeFileSync(path.join(HERE, "results", "redundancy.json"), JSON.stringify({ kind: "redundancy", models: out }, null, 1));
  console.table(Object.fromEntries(Object.entries(out).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).map(([a, b]) => [a, b == null ? null : +b.toFixed(2)]))])));
}
