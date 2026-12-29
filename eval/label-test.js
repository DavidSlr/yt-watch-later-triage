// Does the "worth watching" label land on the right takeaways? Compares wordings of the
// label rule with Haiku 5.5 on the subscription (claude -p, quality only, never cost).
// Referees read the transcript and rate every takeaway WITHOUT seeing its label.
//
// Usage: node eval/label-test.js run   <set> [variant…]   -> eval/data/label-test/<variant>/ (gitignored)
//        node eval/label-test.js judge <set>              -> eval/data/label-test/judge-<model>/
//        node eval/label-test.js score <set> [-v]
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { WLA_PROMPTS } from "./lib/shipped.js";
import { callClaudeCli, loadEnv } from "./lib/providers.js";
import { seededOrder } from "./judge.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, "data", "label-test");
const SETS = {
  tune: ["6zaq-9Z4poE", "h6faatE8b9Q", "arj7oStGLkU", "JNuORofHhrk", "GozL1sf4IsQ", "HHdoEyKCDvo", "uzkD5SeuwzM", "Dst8gup22nw", "vWySIREExjo", "Fj0JEGTDBns"],
  confirm: ["dvbLrwD2SpA", "f1wnYdLEpgI", "rxnd8QHbX70", "YkBX8KyBAcs", "J-sMqnzHwI0", "Wcv0600V5q4", "sHtP4YmqyjY", "QWm_gX4Xrso", "Wb8HbFJ812g", "a5Q4ekl226s"],
};
const REFEREES = ["claude-opus-5-5", "claude-sonnet-5-5"];

const rule = (a, b, none) => `- Set "label" by asking: after reading this point, would the user still gain a lot by watching that
  part of the video? There are only two reasons to say yes:
  ${a}: the passage SHOWS something words cannot carry — steps on a screen, a hand technique, a
  before/after, a chart, footage. You only have the transcript, so look for signs: the speaker
  points at things ("as you can see", "here", "like this") or performs the action while talking.
  ${b}: the passage EXPLAINS something too involved for one or two sentences — a chain of
  reasoning, a mechanism or a worked example that the user would only half understand from the point.
  Otherwise use "simple": plain facts, news, opinions, and tips the user can follow from the text
  alone, even if they are important or interesting. Do not explain the label in the point.
`;
const START = '- Classify as "simple"', END = "- Leave out sponsor";
const swap = (text, by) => text.slice(0, text.indexOf(START)) + by + text.slice(text.indexOf(END));
// "current" is the wording before this test; "flex" is what the extension ships since.
const BASE = JSON.parse(fs.readFileSync(path.join(HERE, "label-test-baseline.json"), "utf8"));
const shipped = BASE.takeaways;
const VARIANTS = {
  current: { takeaways: shipped, system: BASE.system, general: BASE.list_general },
  twocases: { takeaways: swap(shipped, rule('"worth watching", case 1', '"worth watching", case 2')), system: BASE.system, general: BASE.list_general },
  named: {
    takeaways: swap(shipped, rule('"visual"', '"in depth"')).replaceAll('"simple"|"worth watching"', '"simple"|"visual"|"in depth"'),
    general: BASE.list_general,
    system: BASE.system.replaceAll('"simple"|"worth watching"', '"simple"|"visual"|"in depth"'),
  },
};

// flex: the named kinds, a few-word reason in its own field, and a count that follows the content
// up to a limit computed from the length (only the first ~50 minutes are sent to the model).
const minutes = (d) => String(d ?? "").split(":").reduce((a, x) => a * 60 + Number(x), 0) / 60;
export const maxPoints = (d) => Math.min(10, Math.max(4, Math.round(4 + minutes(d) / 8)));
const SHAPE = '"label": "simple"|"visual"|"in depth", "why": "string or null"';
const COUNT = `Otherwise return as many points as the video has important, distinct things to say, and at most
{{maxPoints}}. That is a limit, not a target: a video with one idea needs only 2 or 3 points. Before you add
a point, ask whether the user would miss it. If not, leave it out.`;
VARIANTS.flex = {
  takeaways: swap(shipped, rule('"visual"', '"in depth"') + `- "why": for "visual" and "in depth", say in 2-6 words what the user gets by watching that they do not
  get from the point, e.g. "shows the wrist angle", "walks through the calculation". Name the thing;
  never write "more detail" or "worth watching". Use null for "simple".
`).replaceAll('"label": "simple"|"worth watching"', SHAPE),
  system: BASE.system.replaceAll('"label": "simple"|"worth watching"', SHAPE),
  general: BASE.list_general.replace(/Otherwise list 1–5 key points\./, () => COUNT),
};
// flex2: flex, plus the two kinds of points flex missed on the tuning videos.
const patch = (t, pairs) => pairs.reduce((x, [from, to]) => { if (!x.includes(from)) throw new Error("no match: " + from); return x.replace(from, () => to); }, t);
VARIANTS.flex2 = { ...VARIANTS.flex, takeaways: patch(VARIANTS.flex.takeaways, [
  ['or performs the action while talking.', `or performs the action while talking. A physical
  technique counts even without such words when the right angle, grip, movement or look decides
  whether it works (sharpening, cooking, exercise, crafts).`],
  ['that the user would only half understand from the point.', `that the user would only half understand from the point.
  Typical: the point states THAT something is so, and the passage explains step by step HOW or WHY.`],
]) };

const read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const snapOf = (id) => read(path.join(HERE, "data", "snapshots", `${id}.json`));
const parse = (raw) => JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
async function pool(jobs, n, fn) { const q = [...jobs]; await Promise.all(Array.from({ length: n }, async () => { while (q.length) await fn(q.shift()); })); }
async function save(file, make) {
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let i = 1; i <= 2; i++) {
    try { fs.writeFileSync(file, JSON.stringify(await make(), null, 1)); return; }
    catch (e) { console.log(`${path.relative(OUT, file)} attempt ${i}: ${e.message.slice(0, 150)}`); }
  }
}

async function run(ids, names) {
  await pool(names.flatMap(v => ids.map(id => [v, id])), 10, async ([v, id]) => {
    await save(path.join(OUT, v, `${id}.json`), async () => {
      const s = snapOf(id), sec = WLA_PROMPTS.sections, keep = { ...sec };
      sec.takeaways = VARIANTS[v].takeaways; // swapped only while buildPrompt runs (synchronous)
      if (VARIANTS[v].general) sec.list_general = VARIANTS[v].general.replace("{{maxPoints}}", maxPoints(s.video.duration));
      const prompt = WLA_PROMPTS.buildPrompt(s.video, s.comments, s.transcript, s.transcriptLang);
      Object.assign(sec, keep);
      return parse((await callClaudeCli("claude-haiku-5-5", prompt, { system: VARIANTS[v].system })).raw);
    });
  });
}

// All takeaways of a video from every variant, shuffled, labels removed.
function pointsOf(id) {
  const all = Object.keys(VARIANTS).flatMap(v => {
    const f = path.join(OUT, v, `${id}.json`);
    return fs.existsSync(f) ? (read(f).takeaways ?? []).map((t, i) => ({ key: `${v}:${i}`, v, ...t })) : [];
  });
  return seededOrder(all.map(p => p.key), `lt:${id}`).map(k => all.find(p => p.key === k));
}
const SYSTEM = `A tool turns a YouTube video into short takeaways so people can decide whether to watch it.
For each takeaway, read the transcript passage around its timestamp and decide what a person who has
only read the takeaway would gain by watching that part:
- "visual": the picture matters — something is shown (screen steps, hand technique, before/after, chart,
  footage) that the words cannot carry. Judge from what the speaker says and does.
- "depth": the passage explains something involved (reasoning, mechanism, worked example) that the
  takeaway cannot carry, and the person would understand clearly more.
- "none": the takeaway already gives what matters, or the passage adds only small talk or minor detail.
Be strict: a passage being interesting or slightly longer than the takeaway is not enough.
Reply with one JSON object and nothing else: {"1": "visual"|"depth"|"none", "2": …}`;
async function judge(ids) {
  await pool(REFEREES.flatMap(m => ids.map(id => [m, id])), 10, async ([m, id]) => {
    const pts = pointsOf(id);
    const sig = crypto.createHash("sha256").update(JSON.stringify(pts.map(p => p.point))).digest("hex").slice(0, 8);
    await save(path.join(OUT, `judge-${m}`, `${id}-${sig}.json`), async () => {
      const s = snapOf(id), tx = WLA_PROMPTS.capTranscript(s.transcript, undefined, s.video.duration).text;
      const prompt = `# Video\n${s.video.title}\n\n# Transcript\n${tx}\n\n# Takeaways\n${pts.map((p, i) => `${i + 1}. [${p.ts}] ${p.point}`).join("\n")}`;
      const j = parse((await callClaudeCli(m, prompt, { system: SYSTEM, thinking: true, timeoutMs: 300000 })).raw);
      const r = Object.fromEntries(pts.map((p, i) => [p.key, j[i + 1]]));
      if (Object.values(r).some(x => !["visual", "depth", "none"].includes(x))) throw new Error("incomplete reply");
      return r;
    });
  });
}

function score(ids, verbose) {
  const rows = ids.flatMap(id => {
    const pts = pointsOf(id);
    const sig = crypto.createHash("sha256").update(JSON.stringify(pts.map(p => p.point))).digest("hex").slice(0, 8);
    const js = REFEREES.map(m => path.join(OUT, `judge-${m}`, `${id}-${sig}.json`)).filter(fs.existsSync).map(read);
    return js.length < REFEREES.length ? (console.log(`${id}: not judged by both`), []) : pts.map(p => ({ id, ...p, ref: js.map(j => j[p.key]) }));
  });
  const yes = (x) => x !== "none", pct = (a, b) => b ? `${Math.round(100 * a / b)}% (${a}/${b})` : "–";
  const table = {};
  for (const v of Object.keys(VARIANTS)) {
    const r = rows.filter(x => x.v === v); if (!r.length) continue;
    const on = r.filter(x => x.label !== "simple"), clear = r.filter(x => yes(x.ref[0]) === yes(x.ref[1]));
    const both = clear.filter(x => yes(x.ref[0]));
    table[v] = {
      points: r.length, "over the limit": v === "flex" ? ids.filter(id => WLA_PROMPTS.listCount(snapOf(id).video.title) == null && r.filter(x => x.id === id).length > maxPoints(snapOf(id).video.duration)).length : undefined, labelled: pct(on.length, r.length),
      "right when labelled (both)": pct(on.filter(x => x.ref.every(yes)).length, on.length),
      "wrong when labelled (both none)": pct(on.filter(x => !x.ref.some(yes)).length, on.length),
      "found of needed": pct(both.filter(x => x.label !== "simple").length, both.length),
      "agrees where referees agree": pct(clear.filter(x => (x.label !== "simple") === yes(x.ref[0])).length, clear.length),
    };
  }
  console.log(JSON.stringify(table, null, 1));
  console.log("referees agree yes/no:", pct(rows.filter(x => yes(x.ref[0]) === yes(x.ref[1])).length, rows.length),
    "| yes rate", REFEREES.map((m, i) => `${m} ${pct(rows.filter(x => yes(x.ref[i])).length, rows.length)}`).join(", "));
  const named = rows.filter(x => ["named", "flex"].includes(x.v) && x.label !== "simple" && x.ref.every(yes) && x.ref[0] === x.ref[1]);
  if (named.length) console.log("right kind (visual / in depth)", pct(named.filter(x => (x.label === "visual") === (x.ref[0] === "visual")).length, named.length));
  if (verbose) for (const x of rows) console.log(`${x.id} ${x.v.padEnd(8)} ${x.label.padEnd(14)} ref=${x.ref.join("/").padEnd(13)} ${x.ts} ${x.why ? `<${x.why}> ` : ""}${x.point.slice(0, 130)}`);
}

const [cmd, set, ...rest] = process.argv.slice(2);
if (!SETS[set] || !["run", "judge", "score"].includes(cmd)) { console.error("Usage: node eval/label-test.js run|judge|score tune|confirm [variant…]"); process.exit(1); }
loadEnv();
if (cmd === "run") await run(SETS[set], rest.length ? rest : Object.keys(VARIANTS));
if (cmd === "judge") await judge(SETS[set]);
if (cmd === "score") score(SETS[set], rest.includes("-v"));
