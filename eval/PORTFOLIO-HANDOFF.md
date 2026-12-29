# Handoff: LLM benchmark for YT Watch Later Triage

Facts for writing the portfolio case study. Safe to publish: no transcripts, comments, keys or personal data. Full numbers: [REPORT.md](REPORT.md).

## 1. Summary

The extension sends a video's transcript and comments to an LLM and shows a summary, a click-bait answer, takeaways with timestamps, tags and comment sentiment. This eval measured which model does that job well and what it costs. It covered 14 model setups on 53 videos (57 cases, because 4 videos were also run without their transcript). Inputs were frozen on 2026-12-18 and later refreshed to full transcripts, the benchmark ran on 2026-12-21, one person compared outputs on 2026-12-23, and the prompt changes were checked from 2026-12-23 to 2026-12-26.

## 2. Results

| Model | Quality score | Checks passed (95% range) | Accuracy, judge (1–5) | Typical time | Cost per 100 | Cost per good analysis |
|---|---|---|---|---|---|---|
| **Sonnet 5.5** | 96.2 | 98% (91%–100%) | 4.66 | 8.0 s | $3.131 | $0.032 |
| **Mistral 5 Flash** | 96.2 | 96% (88%–99%) | 4.82 | 11.1 s | $0.126 | $0.0013 |
| Haiku 5.5, no output limit | 94.0 | 96% (88%–99%) | 4.53 | 13.3 s | $0.261 | $0.0027 |
| Gemini 2.5 Flash | 94.0 | 96% (88%–99%) | 4.53 | 2.2 s | $0.386 | $0.0040 |
| Gemini 3.8 Flash | 91.5 | 93% (83%–97%) | 4.52 | 13.6 s | $1.245 | $0.013 |
| Haiku 5.5, default thinking | 91.4 | 91% (81%–96%) | 4.67 | 10.5 s | $0.220 | $0.0024 |
| Haiku 5.5, low thinking | 91.0 | 93% (83%–97%) | 4.46 | 4.7 s | $0.172 | $0.0018 |
| Gemini 3.5 Flash-Lite | 90.6 | 91% (81%–96%) | 4.57 | 2.3 s | $0.387 | $0.0042 |
| **DeepSeek V4.1 Flash** | 88.3 | 88% (77%–94%) | 4.58 | 4.0 s | $0.119 | $0.0014 |
| Gemini 3.1 Flash-Lite | 87.5 | 89% (79%–95%) | 4.32 | 2.3 s | $0.265 | $0.0030 |
| **GLM 5.3 Flash** | 87.2 | 86% (75%–93%) | 4.60 | 6.5 s | $0.055 | $0.0006 |
| Haiku 5.5, thinking off | 84.6 | 84% (73%–91%) | 4.42 | 4.5 s | $0.146 | $0.0017 |
| Qwen4 35B | 82.3 | 82% (71%–90%) | 4.27 | 3.0 s | $0.066 | $0.0008 |
| Haiku 4.5 | 78.3 | 79% (67%–88%) | 4.08 | 10.0 s | $1.175 | $0.015 |

Quality score = 70% share of analyses that pass every code check + 30% accuracy rated 1–5 by an LLM judge. Cost per good analysis = cost divided by the share that passes every check. Models a few points apart are tied: each pass rate has a range of roughly ±5 to ±12 points.

## 3. Recommendations

- **Best default: Haiku 5.5 with low thinking.** 93% pass, $0.17 per 100 videos, about 5 seconds, and it uses the Claude key the extension already supported. It is now the Claude default.
- **Cheapest acceptable: GLM 5.3 Flash.** $0.06 per 100 videos at 86% passing (the bar was 85%), but the extension does not offer it.
- **Best quality: Sonnet 5.5.** 98% pass, but the lead is within chance and it costs $3.13 per 100 videos.
- **Best value on the numbers alone: Mistral 5 Flash.** It ties with Sonnet at 25 times less cost. It is offered as an option through OpenRouter, but it is not the default: it is slower (about 11 seconds), and its price had a 50% discount. At Mistral's list price it costs about $0.25 per 100 videos, more than Haiku 5.5.

## 4. Surprises and failure patterns

- **The old default was the worst choice.** Haiku 4.5 came last on quality and costs 7 times more than its successor with low thinking. It also altered or invented comment quotes most often.
- **Several "model errors" were really design errors.** Gemini 2.5 Flash read the marker `[12:34]` as 1234 seconds. Letting the model copy the marker and converting it in code raised its pass rate from 16% to 72%, with the same model. Output language and list length ("8 ways to…") also moved into code.
- **Thinking can use up the answer.** Thinking counts towards the output limit. At 2,500 tokens, many answers of thinking models were cut off in the middle of the JSON. The benchmark ran with 8,000. A 60-item list was still cut off there, so the limit is now 24,000.
- **The LLM judge had its own taste.** Its coverage score favoured longer outputs in 73% of cases. On readability it ranked Gemini 2.5 Flash last, while the person ranked it first.
- **Good scores did not mean good reading.** Outputs that passed every check still said the same thing three times, in the summary, the click-bait answer and the first takeaway. Only reading them side by side showed that.

## 5. Method

1. Inputs (metadata, comments, transcripts) were saved once, so every model saw the same thing.
2. The eval loads the extension's real prompt and parser files, not copies.
3. Seven code checks decide whether an analysis is good: readable JSON, right structure, exact list length, timestamps inside the video, real quotes, sentiment that adds up to 100, and the right language.
4. Claude Opus 5.5 rated accuracy against the transcript, with model names hidden and the order shuffled.
5. One person compared 24 pairs blind on which they would rather read.
6. Judge and person agreed in 8 of the 18 pairs where both picked a side. The readability judge was dropped.
7. Three models ran twice to see how much results change by chance: 2 to 5 of 57 cases flipped.
8. Quality and cost were measured separately. Cost is tokens × list price, or the cost OpenRouter reports.
9. Subscription runs (`claude -p`) were used for quality only, never for cost.
10. Cross-check: Haiku 5.5 passed 96% through `claude -p` (no output limit) and 91% through OpenRouter (8,000 tokens).

## 6. Limits

- Small set, mostly English and German. One run per model, except for three.
- The accuracy judge was never checked against a person, and a Claude model rated Claude models.
- The human comparison is one person and 24 pairs.
- **The benchmark ran on the prompt before the last changes.** The new prompt had only small checks: repetition on up to 50 videos with three models, 5 videos with the same three models, and 20 videos with Haiku.
- The new "worth watching" rule did not pick better points than the old one (10 of 23 marked points confirmed by both referee models, 11 of 25 before).
- Haiku 5.5 with low thinking was tested through OpenRouter, not Claude's own API.
- Prices are from 2026-12-18. Mistral 5 Flash was 50% off. Gemini 2.5 Flash was no longer on Google's price page then. Gemini 3.8 Flash allows 20 free requests per day, and its price doubles on 2027-01-01.

## 7. Reproduce

```
node eval/snapshot.js
node eval/run.js <model key from models.json>
node eval/score.js
node eval/judge.js opus && node eval/judge-score.js
node eval/chart.js && node eval/report.js
```

Results are in `eval/results/`, the report in `eval/REPORT.md`, setup in `eval/README.md`. Gitignored: `eval/data/` (transcripts, comments, raw outputs) and `eval/.env` (keys).

## 8. Assets

- `eval/assets/value.svg` and `eval/assets/value.png` (1920 × 1200). Alt text: "Scatter plot of quality score against cost per 100 videos for 14 model setups. Mistral 5 Flash and Sonnet 5.5 share the top score of 96, but Mistral costs $0.13 and Sonnet $3.13. Haiku 4.5 is lowest at 78 and costs $1.18."

## 9. Commit

Benchmark numbers belong to commit `de22eed8d3f9157eaa81fa92d644271a3ed631a7` (prompt version `7242ef2e6bbf`). The report and the improved prompt are in the commit after it.

## 10. Changes made to the extension

In the code now:
- Full transcripts from the harvester; the extension cuts at 50,000 characters, says so, and offers "Analyse full transcript".
- Timestamps, list length, output language and tags are handled in code instead of by the model.
- New "Summary language" setting.
- Output limit raised from 2,500 to 8,000 tokens for the benchmark, then to 24,000.
- Claude default changed from Haiku 4.5 to Haiku 5.5 with low thinking.
- Mistral as a third provider, through OpenRouter, on Mistral's own servers with zero data retention.
- The model field suggests tested models and accepts any other model ID.
- Prompt: no repetition between sections, concrete wording, clear rule for click-bait answers, no sponsor segments, flexible number of takeaways.
- "Worth watching" now comes with a reason of a few words.

Not done yet: the new interface parts have not been tried in Firefox.
