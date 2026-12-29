// Aggregates the LLM judge's ratings per model. Writes eval/results/judge-<judge>.json:
// scores and ids only, no model text. These ratings were not checked against a person
// (the human comparison is in preference.js and covers readability only).
//
// Usage: node eval/judge-score.js [opus|gpt ...]   (default: every judge with ratings)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JDIR = path.join(HERE, "data", "judge");
const RESULTS = path.join(HERE, "results");
const CRITERIA = ["faithfulness", "coverage", "clickbait"];
const models = JSON.parse(fs.readFileSync(path.join(HERE, "models.json"), "utf8")).models;

const mean = (xs) => { const v = xs.filter(x => typeof x === "number"); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };

// One flat list of { caseId, modelKey, faithfulness, coverage, clickbait, issue }.
function loadJudge(judgeKey) {
  const dir = path.join(JDIR, judgeKey);
  const rows = [], meta = { calls: 0, errors: 0, titleNeedsAnswer: {}, costUsd: 0, latencyMs: [] };
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith(".json"))) {
    const rec = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    meta.calls++;
    if (rec.error || !rec.result) { meta.errors++; continue; }
    meta.titleNeedsAnswer[rec.caseId] = !!rec.result.titleNeedsAnswer;
    meta.costUsd += rec.providerCostUsd ?? 0;
    meta.latencyMs.push(rec.latencyMs);
    for (const [letter, modelKey] of Object.entries(rec.order)) {
      const r = rec.result.ratings?.[letter];
      if (!r) continue;
      const num = (x) => Number.isInteger(x) && x >= 1 && x <= 5 ? x : null;
      rows.push({ caseId: rec.caseId, modelKey, faithfulness: num(r.faithfulness), coverage: num(r.coverage), clickbait: r.clickbait == null ? null : num(r.clickbait), hasIssue: !!(r.issue && r.issue.trim()) });
    }
  }
  return { rows, meta };
}

let judges = process.argv.slice(2);
if (!judges.length) judges = fs.existsSync(JDIR) ? fs.readdirSync(JDIR) : [];
for (const judgeKey of judges) {
  const { rows, meta } = loadJudge(judgeKey);
  const perModel = {};
  for (const k of [...new Set(rows.map(r => r.modelKey))]) {
    const rs = rows.filter(r => r.modelKey === k);
    perModel[k] = {
      label: models[k]?.label ?? k,
      outputsJudged: rs.length,
      ...Object.fromEntries(CRITERIA.map(c => [c, mean(rs.map(r => r[c]))])),
      clickbaitRated: rs.filter(r => r.clickbait != null).length,
      flaggedShare: rs.filter(r => r.hasIssue).length / rs.length,
      // Share of outputs the judge rated 4+ on both faithfulness and coverage.
      goodShare: rs.filter(r => r.faithfulness >= 4 && r.coverage >= 4).length / rs.length,
    };
  }

  const out = {
    judge: judgeKey,
    calls: meta.calls, errors: meta.errors,
    costUsd: meta.costUsd || null,
    latencyMsMean: mean(meta.latencyMs),
    perModel,
    cases: rows.map(({ caseId, modelKey, faithfulness, coverage, clickbait }) => ({ caseId, modelKey, faithfulness, coverage, clickbait })),
  };
  fs.writeFileSync(path.join(RESULTS, `judge-${judgeKey}.json`), JSON.stringify(out, null, 1));
  console.log(`judge ${judgeKey}: ${meta.calls} videos (${meta.errors} errors), ${rows.length} outputs rated`);
  for (const [k, m] of Object.entries(perModel).sort((a, b) => b[1].goodShare - a[1].goodShare)) {
    console.log(`  ${k.padEnd(28)} faith ${m.faithfulness?.toFixed(2)}  cover ${m.coverage?.toFixed(2)}  cb ${m.clickbait?.toFixed(2) ?? "-"}  good ${(m.goodShare * 100).toFixed(0)}%`);
  }
}
