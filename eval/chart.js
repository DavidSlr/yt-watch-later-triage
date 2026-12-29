// Draws eval/assets/value.svg: composite quality against cost per 100 videos.
// Usage: node eval/chart.js   (PNG: open the SVG in a headless browser, see README)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadScored } from "./lib/composite.js";
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "assets");
const rows = loadScored();
const W = 960, H = 600, L = 64, R = 36, T = 116, B = 64;
const X0 = Math.log10(0.04), X1 = Math.log10(5), Y0 = 76, Y1 = 100;
const x = (c) => L + (Math.log10(c) - X0) / (X1 - X0) * (W - L - R), y = (s) => H - B - (s - Y0) / (Y1 - Y0) * (H - T - B);
const fam = (k) => k.startsWith("claude") ? 0 : k.startsWith("gemini") ? 1 : 2;
const COLOR = ["#257de0", "#f47230", "#00b894"], NAMES = ["Claude", "Gemini", "Open-weight and others"];
// Label positions by hand: [dx, dy, anchor]; default is right of the dot.
const POS = { "claude-haiku-5.5-cli": [0, -13, "middle"], "gemini-2.5-flash": [11, 4, "start"], "claude-haiku-5.5-or": [11, 0, "start"], "claude-haiku-5.5-or-low": [-4, 21, "start"],
  "gemini-3.5-flash-lite": [11, 8, "start"], "claude-sonnet-5.5-cli": [0, -13, "middle"], "mistral-5-flash": [0, -13, "middle"], "deepseek-v4.1-flash": [2, 21, "start"], "glm-5.3-flash": [0, 21, "middle"] };
const t = (X, Y, s, o = "") => `<text x="${X.toFixed(1)}" y="${Y.toFixed(1)}" ${o}>${s}</text>`;
let g = "";
for (const v of [80, 85, 90, 95, 100]) g += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="#e8e8e8"/>` + t(L - 10, y(v) + 4, v, 'text-anchor="end" class="s"');
for (const v of [0.05, 0.1, 0.2, 0.5, 1, 2, 4]) g += `<line x1="${x(v)}" x2="${x(v)}" y1="${H - B}" y2="${H - B + 5}" stroke="#b5b5b5"/>` + t(x(v), H - B + 20, `$${v < 1 ? v.toFixed(2) : v}`, 'text-anchor="middle" class="s"');
g += `<line x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}" stroke="#b5b5b5"/>`;
const front = rows.filter(r => r.pareto).sort((a, b) => a.cost - b.cost);
g += `<path d="${front.map((r, i) => i ? `H${x(r.cost).toFixed(1)}V${y(r.score).toFixed(1)}` : `M${x(r.cost).toFixed(1)} ${y(r.score).toFixed(1)}`).join("")}" fill="none" stroke="#8c8c8c" stroke-width="2" stroke-dasharray="5 4"/>`;
for (const r of rows) {
  const [dx, dy, a] = POS[r.key] ?? [11, 4, "start"];
  g += `<circle cx="${x(r.cost).toFixed(1)}" cy="${y(r.score).toFixed(1)}" r="6" fill="${COLOR[fam(r.key)]}" stroke="#fff" stroke-width="2"><title>${r.name}: score ${r.score.toFixed(1)}, $${r.cost.toFixed(3)} per 100 videos</title></circle>`;
  g += t(x(r.cost) + dx, y(r.score) + dy, r.name, `text-anchor="${a}" class="${r.pareto ? "b" : "l"}" paint-order="stroke" stroke="#fff" stroke-width="4"`);
}
let lx = L;
NAMES.forEach((n, i) => { g += `<circle cx="${lx + 6}" cy="88" r="6" fill="${COLOR[i]}"/>` + t(lx + 18, 92, n, 'class="l"'); lx += 40 + n.length * 7.2; });
g += `<line x1="${lx}" x2="${lx + 26}" y1="88" y2="88" stroke="#8c8c8c" stroke-width="2" stroke-dasharray="5 4"/>` + t(lx + 34, 92, "Best quality for the price", 'class="l"');
g += t(L, 34, "Paying more buys little extra quality for this job", 'class="h"') + t(L, 58, "Quality score (70% code checks, 30% accuracy rated by an LLM judge) against cost. The axis starts at 76.", 'class="s2"');
g += t(W - R, H - 14, "Cost per 100 videos in USD, log scale", 'text-anchor="end" class="s"');
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, "value.svg"), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Scatter plot of quality score against cost per 100 videos for ${rows.length} model setups"><style>text{font-family:system-ui,"Segoe UI",sans-serif;font-size:13px;fill:#191919}.s{fill:#666;font-size:12px}.s2{fill:#666;font-size:14px}.l{fill:#444;font-size:12.5px}.b{font-weight:600}.h{font-size:20px;font-weight:600}</style><rect width="${W}" height="${H}" fill="#fff"/>${g}</svg>\n`);
console.log("frontier:", front.map(r => `${r.name} ${r.score.toFixed(2)} $${r.cost.toFixed(3)}`).join(" -> "));
