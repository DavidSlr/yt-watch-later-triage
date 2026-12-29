// Reading preference: "which of these two would you rather read?" Two outputs
// for the same video side by side, model names hidden. A person answers a small
// set; the LLM judge answers the same question on every video, and is only
// trusted as far as it agrees with the person. Neither sees the transcript:
// this measures how well an output reads, not whether it is correct.
//
// Usage: node eval/preference.js page    -> eval/data/preference.html (gitignored)
//        node eval/preference.js judge   -> eval/data/preference-judge/<caseId>.json (gitignored)
//        node eval/preference.js score   -> eval/results/preference.json (ids and counts only)
// The page downloads preference-human.json; put it in eval/ (ids and choices only).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { WLA_PROMPTS } from "./lib/shipped.js";
import { callClaudeCli, loadEnv } from "./lib/providers.js";
import { loadOutputs, seededOrder } from "./judge.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SNAP = path.join(HERE, "data", "snapshots");
const JUDGED = path.join(HERE, "data", "preference-judge");
const HUMAN = path.join(HERE, "preference-human.json");

// The realistic candidates for the extension's default, plus the quality ceiling.
const MODELS = ["gemini-2.5-flash", "claude-haiku-5.5-or-low", "mistral-5-flash", "claude-sonnet-5.5-cli"];
const PAIRS = MODELS.flatMap((a, i) => MODELS.slice(i + 1).map(b => [a, b]));
const PER_PAIR = 4; // comparisons per pair for the person
const JUDGE_MODEL = "claude-opus-5-5";

const hash = (s) => crypto.createHash("sha256").update(`pref-v1:${s}`).digest("hex");
const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const pairKey = (a, b) => `${a} vs ${b}`;

function cases() {
  return fs.readdirSync(SNAP).filter(f => !f.includes("__notx")).map(f => {
    const snap = read(path.join(SNAP, f));
    return { caseId: snap.caseId, snap, outputs: loadOutputs(snap.caseId, MODELS) };
  // Very long lists compare 20-60 near-identical items: no reading difference, much work.
  }).filter(c => (WLA_PROMPTS.listCount(c.snap.video.title) ?? 0) <= 10);
}
// Which model is shown first: a fixed coin flip per video and pair.
const sides = (caseId, [a, b]) => parseInt(hash(`side:${caseId}:${a}:${b}`).slice(0, 2), 16) % 2 ? [a, b] : [b, a];
const show = (d) => ({ summary: d.summary, clickbait: d.clickbait, takeaways: (d.takeaways ?? []).map(t => ({ label: t.label, point: t.point })) });
const words = (d) => [d.summary, d.clickbait, ...(d.takeaways ?? []).map(t => t.point)].join(" ").split(/\s+/).filter(Boolean).length;

// ---------------------------------------------------------------------------
function page() {
  const pool = cases().filter(c => /^(en|de)/.test(c.snap.transcriptLang ?? ""));
  const used = new Set(), items = [];
  for (let round = 0; round < PER_PAIR; round++) {
    for (const pair of PAIRS) {
      const c = seededOrder(pool.map(x => x.caseId), `pick:${pairKey(...pair)}`)
        .map(id => pool.find(x => x.caseId === id))
        .find(x => !used.has(x.caseId) && pair.every(k => x.outputs[k]));
      if (!c) continue;
      used.add(c.caseId);
      const [l, r] = sides(c.caseId, pair);
      items.push({ caseId: c.caseId, title: c.snap.video.title, channel: c.snap.video.channel, duration: c.snap.video.duration,
        left: l, right: r, L: show(c.outputs[l]), R: show(c.outputs[r]) });
    }
  }
  const template = fs.readFileSync(path.join(HERE, "preference-page.html"), "utf8");
  fs.writeFileSync(path.join(HERE, "data", "preference.html"),
    template.replace("/*DATA*/null", () => JSON.stringify(items).replace(/</g, "\\u003c")));
  console.log(`eval/data/preference.html: ${items.length} comparisons, ${used.size} videos`);
}

// ---------------------------------------------------------------------------
const SYSTEM = `You compare outputs of a tool that tells people what a YouTube video in their "Watch Later"
list is about, so they can decide whether to watch it. For one video you get several independent
pairs. For each pair answer one question: which would a busy person rather read? Consider how easily
it gets the point across: clear wording, a natural flow, the right level of detail, concrete rather
than generic. Longer is not better, and shorter is not better. Do not judge factual accuracy; you do
not have the transcript. Say "same" only when you would not care which one you got.

Reply with one JSON object and nothing else:
{"1": {"pick": "left"|"right"|"same", "why": "under 12 words"}, "2": …}`;

const asText = (d) => [`Summary: ${d.summary}`, d.clickbait ? `Click-bait answer: ${d.clickbait}` : null, "Takeaways:",
  ...(d.takeaways ?? []).map(t => `- ${t.point}`)].filter(Boolean).join("\n");

async function judge() {
  loadEnv();
  fs.mkdirSync(JUDGED, { recursive: true });
  const queue = cases().filter(c => !fs.existsSync(path.join(JUDGED, `${c.caseId}.json`)));
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (queue.length) {
      const c = queue.shift();
      const pairs = seededOrder(PAIRS.map(p => pairKey(...p)), c.caseId).map(k => PAIRS.find(p => pairKey(...p) === k))
        .filter(p => p.every(k => c.outputs[k])).map(p => ({ pair: pairKey(...p), sides: sides(c.caseId, p) }));
      const prompt = [`Video title: ${c.snap.video.title}`, ...pairs.map((p, i) =>
        `\n## Pair ${i + 1}\n### left\n${asText(c.outputs[p.sides[0]])}\n### right\n${asText(c.outputs[p.sides[1]])}`)].join("\n");
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const { raw } = await callClaudeCli(JUDGE_MODEL, prompt, { system: SYSTEM, thinking: true, timeoutMs: 600000 });
          const j = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
          const votes = pairs.map((p, i) => ({ ...p, pick: j[i + 1]?.pick, why: j[i + 1]?.why }));
          if (votes.some(v => !["left", "right", "same"].includes(v.pick))) throw new Error("incomplete reply");
          fs.writeFileSync(path.join(JUDGED, `${c.caseId}.json`), JSON.stringify({ caseId: c.caseId, judgeModel: JUDGE_MODEL, votes }, null, 1));
          console.log(`${c.caseId}: ok ${votes.length} pairs`);
          break;
        } catch (e) {
          console.log(`${c.caseId}: attempt ${attempt} ${e.message.slice(0, 160)}`);
          if (e.retryable === false) return; // auth or usage problem: stop this worker
          await new Promise(r => setTimeout(r, 10000 * attempt));
        }
      }
    }
  }));
}

// ---------------------------------------------------------------------------
function tally(votes) {
  const wins = Object.fromEntries(MODELS.map(k => [k, { win: 0, loss: 0, same: 0 }]));
  const pairs = Object.fromEntries(PAIRS.map(p => [pairKey(...p), { first: 0, second: 0, same: 0 }]));
  for (const v of votes) {
    const [a, b] = PAIRS.find(p => p.includes(v.left) && p.includes(v.right));
    const w = v.pick === "left" ? v.left : v.pick === "right" ? v.right : null;
    if (!w) { wins[a].same++; wins[b].same++; pairs[pairKey(a, b)].same++; continue; }
    wins[w].win++; wins[w === a ? b : a].loss++;
    pairs[pairKey(a, b)][w === a ? "first" : "second"]++;
  }
  // Preference score: a win counts 1, "same" counts half.
  for (const x of Object.values(wins)) { const n = x.win + x.loss + x.same; x.score = n ? (x.win + x.same / 2) / n : null; }
  return { comparisons: votes.length, models: wins, pairs };
}

function score() {
  const judgeVotes = (fs.existsSync(JUDGED) ? fs.readdirSync(JUDGED) : []).flatMap(f => {
    const r = read(path.join(JUDGED, f));
    return r.votes.map(v => ({ caseId: r.caseId, left: v.sides[0], right: v.sides[1], pick: v.pick }));
  });
  const out = { question: "Which would you rather read?", judgeModel: JUDGE_MODEL, judge: tally(judgeVotes) };
  // Bias checks: does the judge favour a side, or simply the longer text?
  const decided = judgeVotes.filter(v => v.pick !== "same");
  const longer = decided.map(v => { const o = loadOutputs(v.caseId, [v.left, v.right]); const l = words(o[v.left]), r = words(o[v.right]); return l === r ? null : (l > r) === (v.pick === "left"); }).filter(x => x !== null);
  out.judgeBias = { pickedLeft: decided.filter(v => v.pick === "left").length / decided.length, pickedLonger: longer.filter(Boolean).length / longer.length };
  if (fs.existsSync(HUMAN)) {
    const human = read(HUMAN).votes.filter(v => v.pick);
    out.human = tally(human);
    const both = human.map(h => ({ h, j: judgeVotes.find(j => j.caseId === h.caseId && j.left === h.left && j.right === h.right) })).filter(x => x.j);
    const clear = both.filter(x => x.h.pick !== "same" && x.j.pick !== "same");
    out.agreement = { comparisons: both.length, exact: both.filter(x => x.h.pick === x.j.pick).length, bothDecided: clear.length, sameWinner: clear.filter(x => x.h.pick === x.j.pick).length };
  }
  fs.writeFileSync(path.join(HERE, "results", "preference.json"), JSON.stringify(out, null, 1));
  console.log(JSON.stringify(out, null, 1));
}

const cmd = { page, judge, score }[process.argv[2]];
if (!cmd) { console.error("Usage: node eval/preference.js page|judge|score"); process.exit(1); }
await cmd();
