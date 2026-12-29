// Finds candidate videos for the frozen set via anonymous YouTube search.
// Output (candidate ids + titles) goes to stdout; the curated pick lives in
// videos.json. Usage: node eval/discover.js > candidates.json
import { search, fetchWatchPage } from "./lib/youtube.js";

const QUERIES = [
  // list videos (list detection)
  "5 tips to learn faster", "7 mistakes beginners make in python", "10 things I wish I knew before buying an electric car",
  "8 ways to save money on groceries", "top 10 linux commands", "3 reasons you should not buy",
  "5 Tipps für besseren Schlaf", "7 Fehler beim Bewerbungsgespräch", "10 Dinge die du über Steuern wissen musst",
  // click-bait questions / promises
  "is it worth it in 2025", "the truth about intermittent fasting", "you won't believe what happened",
  "is AI going to take my job", "why everyone is wrong about", "Lohnt sich das wirklich",
  // tutorials / demos
  "git rebase tutorial", "excel pivot table tutorial", "how to sharpen a kitchen knife", "Blender donut tutorial part 1",
  // talks, documentaries, news, reviews, entertainment
  "ted talk procrastination", "documentary deep sea", "Doku Energiewende", "tech news this week",
  "iphone review", "podcast interview long form", "stand up comedy clip", "Kurzgesagt Deutsch",
  // other languages
  "receta de paella tradicional", "astuces cuisine rapide",
];

const { cfg } = await fetchWatchPage("uzkD5SeuwzM");
const all = [];
for (const q of QUERIES) {
  try {
    const r = await search(q, cfg);
    all.push(...r.slice(0, 4).map(v => ({ query: q, ...v })));
  } catch (e) { console.error(q, e.message); }
  await new Promise(r => setTimeout(r, 400));
}
console.log(JSON.stringify(all, null, 1));
