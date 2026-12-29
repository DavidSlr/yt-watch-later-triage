# LLM eval for the AI analysis

Measures how well different models do the extension's analysis job (summary, click-bait answer, takeaways, tags, comment sentiment) and what each costs. Results: [REPORT.md](REPORT.md).

## What it runs

The eval runs the **shipped** code, not a copy:

- `pages/prompts.js` (`WLA_PROMPTS.buildPrompt` and the system prompt) and `pages/ai.js` (`callGemini`, `callClaude`, `parseAnalysis`) are loaded into Node unchanged via a small `vm` shim (`lib/shipped.js`). Each result records a hash of both files.
- Comments are extracted with `content.js`'s own `findCommentsContinuation` / `extractCommentTexts` (limit 30, like `watchlater.js`); transcripts come from `harvester/transcript.js` (same caption track choice, same `[M:SS]` markers). The harvester returns the full transcript; the prompt is built with the shipped `WLA_PROMPTS.buildPrompt`, which cuts transcripts over 50,000 characters (`capTranscript`, ≈ the first 50 minutes) and adds a cut note, exactly as the extension does by default. The scorer applies the same cut, so its checks see what the model saw. Snapshots taken before harvester 0.2.2 were cut at 10,000 characters; `node eval/snapshot.js --transcripts-only` refetches just the transcripts and keeps metadata and comments frozen.

Differences from the extension, all on the input side: the snapshot fetches YouTube logged out, `uploadDate` is the publish date (the extension shows YouTube's relative text, e.g. "3 weeks ago"), and `description` is the first 150 characters of the description (the extension gets the playlist's description snippet).

## Files

| Path | What | Committed |
|---|---|---|
| `videos.json` | The frozen set: 53 video IDs by bucket, plus 4 transcript-withheld variants | yes |
| `labels.json` | Hand labels (click-bait yes/no per title) | yes |
| `models.json` | Model keys, provider, exact ID, pinned OpenRouter upstream | yes |
| `prices.json` | List prices per 1M tokens with a date stamp | yes |
| `discover.js` | Anonymous YouTube search used to find candidate videos | yes |
| `snapshot.js` | Freezes inputs (metadata, comments, transcript) | yes |
| `run.js` | One model over all cases | yes |
| `score.js`, `lib/checks.js` | Deterministic checks and aggregates | yes |
| `judge.js`, `judge-score.js` | LLM judge: accuracy and coverage per output, against the transcript | yes |
| `preference.js`, `preference-page.html` | "Which would you rather read?", for a person and for a judge | yes |
| `preference-human.json` | The person's 24 picks (video IDs and choices only) | yes |
| `redundancy.js` | How much an output repeats itself | yes |
| `label-test.js`, `label-test-baseline.json` | Compares wordings of the "worth watching" rule | yes |
| `report.js`, `chart.js`, `lib/composite.js` | Quality score, REPORT.md, value chart | yes |
| `results/*.json` | Per-case check flags and numbers, judge scores, aggregates. No model text, no transcripts, no comments | yes |
| `data/snapshots/` | Frozen inputs (third-party transcripts and comments) | **no** (gitignored) |
| `data/runs/` | Raw model outputs (quote comments) | **no** (gitignored) |
| `.env` | API keys | **no** (gitignored) |

## Setup

Create `eval/.env` (gitignored) with the keys for the arms you want to run:

```
GEMINI_API_KEY=...
OPENROUTER_API_KEY=...
CLAUDE_CODE_OAUTH_TOKEN=...   # from `claude setup-token`, for the claude -p arm
ANTHROPIC_API_KEY=...         # optional: direct Claude API arm
```

## Reproduce

```
node eval/snapshot.js                 # once; skips cases that exist
node eval/run.js gemini-3.1-flash-lite
node eval/run.js mistral-5-flash --rep 2   # optional: a repeat run, to see the variation
node eval/score.js                    # scores every model that has runs
node eval/judge.js opus               # LLM judge, on the Claude subscription
node eval/judge-score.js
node eval/preference.js page          # builds eval/data/preference.html for a person
node eval/preference.js judge && node eval/preference.js score
node eval/redundancy.js
node eval/chart.js && node eval/report.js
```

The benchmark ran on prompt version `7242ef2e6bbf` (hash of `pages/prompts.js`). The prompt was improved afterwards, so check out the commit named in [PORTFOLIO-HANDOFF.md](PORTFOLIO-HANDOFF.md) to repeat it exactly. `results/prompt-changes.json` was written by hand from the small checks made after the change. `assets/value.png` is a 2x screenshot of the SVG:

```
msedge --headless=new --force-device-scale-factor=2 --window-size=960,600 --hide-scrollbars --screenshot=<absolute path>/eval/assets/value.png file:///<absolute path>/eval/assets/value.svg
```

`run.js` retries transport errors (429, 5xx, network) up to 4 times with 5-40 s backoff and records them; it never retries a bad answer, because the extension doesn't either.

## The claude -p arm

Runs `claude -p` from an empty directory with an empty `CLAUDE_CONFIG_DIR`, the extension's system prompt via `--system-prompt`, `--tools ""`, `--strict-mcp-config`, `--setting-sources ""` and `--output-format json`, so no CLAUDE.md, memory, hooks, plugins or MCP servers reach the model. `MAX_THINKING_TOKENS=0` asks the CLI not to think. Haiku 4.5 follows it, but Haiku 5.5 still used about 2,300 thinking tokens per video (Sonnet 5.5 about 230), so read that arm as "thinking on, no output limit". The CLI starts from an empty configuration, and the native `claude.exe` is spawned without a shell (on Windows a shell mangles the arguments). There is no temperature or max_tokens control, so this arm measures quality only. Its cost is computed from tokens × list price, never from the subscription, after taking off the ~400 input tokens of fixed CLI overhead the extension doesn't pay.

## Deterministic checks

Run on the raw JSON (after the shipped fence stripping), because `parseAnalysis()` silently fixes bad enum values. Hard checks (an output is a "good analysis" when none fails): `parseOk`, `schemaOk` (shape, enums, null rules for no transcript / no comments), `listExact` (title says "N tips" → N takeaways), `tsInRange`, `quotesNotFabricated` (each sentiment quote is a real comment: verbatim, or trimmed/spliced with ≥70% of its words from one comment), `sentimentSumOk`, `languageOk`. Also recorded: first-try success (no retry needed), JSON valid on first try, share of quotes verbatim, ts beyond the last transcript marker sent (on a cut transcript: describing what the model never saw), `[3:11]` misread as 311, fence stripping needed, ts present / monotonic / on a transcript marker / pointing at a passage that shares words with the point, click-bait null vs. the hand label.

## Judges

- **Accuracy and coverage** (`judge.js`): Claude Opus 5.5 reads the transcript and rates all outputs for a video, shuffled and without model names. Only accuracy counts in the quality score (30%). Coverage favoured longer outputs, so it is reported in `results/judge-opus.json` only. GPT-6.2 Sol rated 15 videos as a second opinion.
- **Readability** (`preference.js`): the judge and a person answered the same question. They agreed in 8 of 18 decided pairs, so the judge's answer is not used.
