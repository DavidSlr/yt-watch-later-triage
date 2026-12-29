// Freezes the eval inputs: for every video in videos.json, fetch metadata,
// comments (same extraction and limit as the extension) and the transcript
// (the harvester's own transcript.js, so the same caption track is picked).
// Writes eval/data/snapshots/<caseId>.json. These files contain third-party
// content (transcripts, comments) and are gitignored: never commit them.
//
// Usage: node eval/snapshot.js [--force] [--transcripts-only] [videoId ...]
//   --transcripts-only  refetch only the transcript of existing snapshots and keep
//                       their metadata and comments frozen (used when the harvester
//                       stopped cutting transcripts at 10,000 characters)
//
// Cases ending in "__notx" are the same video with the transcript withheld,
// which is what the extension sends when the harvester is offline.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fetchWatchPage, parseMetadata, fetchComments } from "./lib/youtube.js";
import { fetchTranscript } from "../harvester/transcript.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, "data", "snapshots");
fs.mkdirSync(OUT, { recursive: true });

const args = process.argv.slice(2);
const force = args.includes("--force");
const transcriptsOnly = args.includes("--transcripts-only");
const only = args.filter(a => !a.startsWith("--"));
const { videos, noTranscriptVariants = [] } = JSON.parse(fs.readFileSync(path.join(HERE, "videos.json"), "utf8"));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

for (const { videoId, bucket } of videos) {
  if (only.length && !only.includes(videoId)) continue;
  const file = path.join(OUT, `${videoId}.json`);
  if (transcriptsOnly) {
    if (!fs.existsSync(file)) { console.log(`skip ${videoId} (no snapshot)`); continue; }
    const snap = JSON.parse(fs.readFileSync(file, "utf8"));
    const before = snap.transcript?.length ?? 0;
    const t = await fetchTranscript(videoId);
    if (t.status !== "ok" || !t.transcript) { console.log(`${videoId} transcript ${t.status}: kept old one`); continue; }
    if (t.language !== snap.transcriptLang) console.log(`  note: language changed ${snap.transcriptLang} -> ${t.language}`);
    Object.assign(snap, { transcript: t.transcript, transcriptLang: t.language, transcriptStatus: t.status, transcriptFetchedAt: new Date().toISOString() });
    fs.writeFileSync(file, JSON.stringify(snap, null, 1));
    console.log(`${videoId} transcript ${before} -> ${t.transcript.length} chars`);
    await sleep(800);
    continue;
  }
  if (fs.existsSync(file) && !force) { console.log(`skip ${videoId} (exists)`); continue; }

  const snap = { caseId: videoId, videoId, bucket, fetchedAt: new Date().toISOString() };
  try {
    const page = await fetchWatchPage(videoId);
    const meta = parseMetadata(videoId, page.player);
    snap.meta = meta;
    snap.video = { videoId, title: meta.title, channel: meta.channel, duration: meta.duration, uploadDate: meta.uploadDate, description: meta.description };
    try {
      snap.comments = await fetchComments(videoId, page.cfg, page.initial);
      snap.commentsStatus = "ok";
    } catch (e) {
      snap.comments = [];
      snap.commentsStatus = `none: ${e.message}`;
    }
    const t = await fetchTranscript(videoId);
    snap.transcript = t.transcript ?? null;
    snap.transcriptLang = t.language ?? null;
    snap.transcriptStatus = t.status;
    if (t.status === "error") snap.transcriptError = t.job?.message;
  } catch (e) {
    snap.error = e.message;
  }
  fs.writeFileSync(file, JSON.stringify(snap, null, 1));
  console.log(`${videoId} [${bucket}] ${snap.error ?? `${snap.meta.duration} comments=${snap.comments.length} transcript=${snap.transcriptStatus}/${snap.transcriptLang} "${snap.meta.title.slice(0, 50)}"`}`);
  await sleep(800);
}

// Transcript-withheld variants, derived from the frozen snapshot.
for (const videoId of noTranscriptVariants) {
  const src = path.join(OUT, `${videoId}.json`);
  if (!fs.existsSync(src)) continue;
  const snap = JSON.parse(fs.readFileSync(src, "utf8"));
  Object.assign(snap, { caseId: `${videoId}__notx`, bucket: "no_transcript", transcript: null, transcriptLang: null, transcriptStatus: "withheld" });
  fs.writeFileSync(path.join(OUT, `${videoId}__notx.json`), JSON.stringify(snap, null, 1));
}
