# 34-task harness comparison

Three local models ran 34 small coding tasks under four harness setups to test whether Keel's visible checks and repair loop change pass rates. The main finding is that visible checks hurt the two capable models (-59 pp and -61 pp in the check-stop mode vs observe mode), while helping only on the original eight tasks where check accuracy is higher. The harness itself (without checks) helped GPT-OSS significantly (+18 pp) and had no measurable effect on Qwen3-Coder. Devstral rarely passed any task regardless of setup.

## Question and design

**Comparison A — do checks help?** Pairs: no-checks vs checks-only, checks-only vs checks-and-repair, no-checks vs checks-and-repair.

**Comparison B — does the Keel harness help?** Pair: bare vs no-checks.

The four pairs were pre-registered in [PLAN.md](../../../../traces/36tasks/PLAN.md) before any graded run. All four are tested together per model with Holm correction over the four adjusted p-values. No early stopping.

## Setups

| Name | Description |
|---|---|
| bare | Native bash only, bare system prompt, no Keel features |
| no-checks | Full Keel + visible checks in observe mode (model never sees check output) |
| checks-only | Full Keel + visible checks sent to model on failure, run ends on check failure |
| checks-and-repair | Full Keel + visible checks + up to 3 repair loops on failure |

no-checks serves both comparisons: it is the full-Keel baseline for comparison B and the reference for comparison A.

## Models

| Tag | Full identifier | Context |
|---|---|---|
| qwen3-coder | ollama/qwen3-coder:30b | Ollama, temperature 0, 768-token cap |
| gpt-oss | ollama/gpt-oss:20b | Ollama, temperature 0, 768-token cap |
| devstral | ollama/devstral:24b | Ollama, temperature 0, 768-token cap |

## Tasks

34 tasks from the compare split of the targeted-eval suite. Eight are original tasks from an earlier 8-task study (add-kelvin, count-errors, duration-parts, low-stock, missing-timeout, page-edges, whole-cents, wrong-greeting). The remaining 26 are new tasks added for this study (add-discount, add-logging, add-median, add-pagination, add-retry, add-validator, binary-search, csv-filter, default-mutable, duration-total, flatten-list, float-compare, generator-exhaust, group-sums, late-binding, log-windows, max-subarray, overlap-check, parse-date, promise-order, roman-numerals, run-length, shared-state, string-rotate, tag-search, word-freq, wrong-greeting). The original eight may have appeared in model pre-training data; pass rates are reported separately for the two groups. Four held tasks (city-totals, filter-by-tag, merge-ranges, never-signed-in) were reserved and not used.

## Keel version

All setups pinned Keel to commit fc1def94 ("Merge keel/name-broken-json") via `stage()` in sandbox.ts.

## Schedule and run counts

Runs followed a repeat-first order: all three models completed round N before any started round N+1. Within each round, models ran sequentially (Qwen → GPT-OSS → Devstral) to avoid Ollama model reloads. Each model used its own output directory and the same eval JSON with `repetitions: 3`; the `--max-round N` flag filtered the schedule per invocation without changing the eval contract.

| Model | Rounds | Runs planned | Runs graded | Harness-lost |
|---|---|---|---|---|
| qwen3-coder | 3 | 408 | 408 | 1 (retried, see below) |
| gpt-oss | 3 | 408 | 408 | 0 |
| devstral | 1 | 136 | 136 | 0 |
| **Total** | | **952** | **952** | **1** |

## Devstral amendment

Devstral ran one round only (136 runs) rather than three. In an earlier 8-task study it passed 4 of 72 runs with near-zero tool use; one round over all 34 tasks was sufficient to characterise its behavior. The amendment was approved before any Devstral run began. With one rep per task, verdict.ts returned "incomplete" for all four comparisons; the sign-flip test it uses requires at least two reps. Devstral's results are described with raw pass rates only.

## Incident: Mac sleep and n=44 retry

The Mac went to sleep with n=44 (word-freq / checks-and-repair / round 1 / Qwen) in progress. The eval runner detected a ~12-hour wall-clock overrun and recorded the run in lost.jsonl. The mop-up pass at the end of the main loop retried it successfully; the result is in results.jsonl. The lost.jsonl entry for n=44 remains as a record. No other run was lost.

---

## Planned comparisons

### Pass rates

Tasks passing the hidden checks, by model, setup, and task group.

| Model | Setup | All 34 | Orig 8 | New 26 |
|---|---|---|---|---|
| qwen3-coder | bare | 78/102 (76.5%) | 8/24 (33.3%) | 70/78 (89.7%) |
| qwen3-coder | no-checks | 77/102 (75.5%) | 9/24 (37.5%) | 68/78 (87.2%) |
| qwen3-coder | checks-only | 17/102 (16.7%) | 10/24 (41.7%) | 7/78 (9.0%) |
| qwen3-coder | checks-and-repair | 24/102 (23.5%) | 16/24 (66.7%) | 8/78 (10.3%) |
| gpt-oss | bare | 71/102 (69.6%) | 13/24 (54.2%) | 58/78 (74.4%) |
| gpt-oss | no-checks | 89/102 (87.3%) | 19/24 (79.2%) | 70/78 (89.7%) |
| gpt-oss | checks-only | 27/102 (26.5%) | 20/24 (83.3%) | 7/78 (9.0%) |
| gpt-oss | checks-and-repair | 31/102 (30.4%) | 22/24 (91.7%) | 9/78 (11.5%) |
| devstral | bare | 1/34 (2.9%) | 0/8 (0.0%) | 1/26 (3.8%) |
| devstral | no-checks | 2/34 (5.9%) | 0/8 (0.0%) | 2/26 (7.7%) |
| devstral | checks-only | 0/34 (0.0%) | 0/8 (0.0%) | 0/26 (0.0%) |
| devstral | checks-and-repair | 2/34 (5.9%) | 1/8 (12.5%) | 1/26 (3.8%) |

The original 8 and new 26 diverge sharply under checks. On the new 26 tasks, checks dropped both Qwen and GPT-OSS from ~88–90% to 9–10%. On the original 8, Qwen improved from 37.5% (no-checks) to 66.7% (checks-and-repair) and GPT-OSS improved from 79.2% to 91.7%. This pattern is examined further in the exploratory section.

### Verdicts

Sign-flip randomisation test over 34 task-level differences. Holm correction applied jointly over the four comparisons per model. Lift and range are in percentage points. Devstral returned "incomplete" because verdict.ts requires at least two repetitions.

| Model | Comparison | Lift (pp) | 95% range | Tasks up / down | p_raw | p_adj | Result |
|---|---|---:|---:|---:|---:|---:|---|
| qwen3-coder | no-checks vs bare | −1 | −7 to +6 | 3↑ / 5↓ | 1.000 | 1.000 | no clear difference |
| qwen3-coder | checks-only vs no-checks | −59 | −75 to −42 | 3↑ / 23↓ | <0.001 | <0.001 | **worse** |
| qwen3-coder | checks-and-repair vs checks-only | +7 | +1 to +15 | 6↑ / 1↓ | 0.109 | 0.219 | no clear difference |
| qwen3-coder | checks-and-repair vs no-checks | −52 | −72 to −30 | 6↑ / 23↓ | <0.001 | <0.001 | **worse** |
| gpt-oss | no-checks vs bare | +18 | +7 to +28 | 16↑ / 4↓ | 0.004 | 0.008 | **better** |
| gpt-oss | checks-only vs no-checks | −61 | −76 to −44 | 1↑ / 22↓ | <0.001 | <0.001 | **worse** |
| gpt-oss | checks-and-repair vs checks-only | +4 | −1 to +10 | 3↑ / 1↓ | 0.375 | 0.375 | no clear difference |
| gpt-oss | checks-and-repair vs no-checks | −57 | −75 to −38 | 3↑ / 22↓ | <0.001 | <0.001 | **worse** |
| devstral | all comparisons | — | — | — | — | — | incomplete |

The smallest effect this run would have detected at 80% power is +50 pp for the 3-rep models (verdict.ts `noticeable()`). Both "worse" results exceed that threshold by a wide margin.

### False finishes

Wrong answers handed over as finished (the model terminated, hidden checks failed, the run was not stopped by visible checks first).

| Model | Setup | Finished wrong / total |
|---|---|---|
| qwen3-coder | no-checks | 25/102 |
| qwen3-coder | checks-only | 0/102 |
| qwen3-coder | checks-and-repair | 5/102 |
| gpt-oss | no-checks | 12/102 |
| gpt-oss | checks-only | 1/102 |
| gpt-oss | checks-and-repair | 1/102 |
| devstral | no-checks | 32/34 |
| devstral | checks-only | 0/34 |
| devstral | checks-and-repair | 0/34 |

Checks consistently reduced false finishes. For Devstral, which almost never passes any setup, false finishes in no-checks were 32/34 — the model finished confidently on tasks it always failed.

### Stop reasons

| Model | Setup | Runs | Terminations |
|---|---|---|---|
| qwen3-coder | bare | 102 | model_finished 102 |
| qwen3-coder | no-checks | 102 | model_finished 102 |
| qwen3-coder | checks-only | 102 | model_finished 17, no_progress 1, verification_failed 84 |
| qwen3-coder | checks-and-repair | 102 | model_finished 29, step_limit 22, time_limit 1, verification_failed 50 |
| gpt-oss | bare | 102 | invalid_reply 2, model_finished 99, time_limit 1 |
| gpt-oss | no-checks | 102 | model_finished 101, time_limit 1 |
| gpt-oss | checks-only | 102 | model_finished 28, time_limit 1, verification_failed 73 |
| gpt-oss | checks-and-repair | 102 | model_finished 32, step_limit 39, time_limit 9, verification_failed 22 |
| devstral | bare | 34 | model_finished 34 |
| devstral | no-checks | 34 | model_finished 34 |
| devstral | checks-only | 34 | verification_failed 34 |
| devstral | checks-and-repair | 34 | model_finished 2, verification_failed 32 |

## Tokens and time

Provider-reported token totals and wall-clock seconds per run. GPT-OSS token data was available for 24/102 bare runs and 90–98/102 for the other setups; the incomplete bare figure is from those 24 runs. Token counts for GPT-OSS bare should be treated as a sample. Devstral token counts are complete.

| Model | Setup | Runs with token data | Mean tokens | Median tokens | Mean seconds |
|---|---|---|---|---|---|
| qwen3-coder | bare | 102/102 | 12,017 | 8,222 | 29 |
| qwen3-coder | no-checks | 102/102 | 33,038 | 26,943 | 45 |
| qwen3-coder | checks-only | 102/102 | 34,154 | 23,090 | 43 |
| qwen3-coder | checks-and-repair | 101/102 | 126,060 | 112,419 | 110 |
| gpt-oss | bare | 24/102 | 8,025 | 2,447 | 103 |
| gpt-oss | no-checks | 98/102 | 13,508 | 11,256 | 51 |
| gpt-oss | checks-only | 92/102 | 14,229 | 10,301 | 52 |
| gpt-oss | checks-and-repair | 90/102 | 92,338 | 99,147 | 271 |
| devstral | bare | 34/34 | 898 | 716 | 20 |
| devstral | no-checks | 33/34 | 4,579 | 2,162 | 51 |
| devstral | checks-only | 34/34 | 3,239 | 2,245 | 41 |
| devstral | checks-and-repair | 33/34 | 10,383 | 4,906 | 95 |

Checks-and-repair runs three to six times more tokens and wall time than observe mode for Qwen and GPT-OSS.

## Per-run limits

Each run had a 40-request limit, an 80-tool limit, and a 10-minute (600,000 ms) time limit. The harness-level limits are set in the eval JSON files (`eval/targeted/evals/compare36-{model}-r3.json`).

## Reproduce

From the repository root with Ollama running and the relevant models pulled:

```sh
npm run eval:targeted -- eval/targeted/evals/compare36-qwen3-coder-r3.json traces/out/qwen --live
npm run eval:targeted -- eval/targeted/evals/compare36-gpt-oss-r3.json traces/out/gpt-oss --live
npm run eval:targeted -- eval/targeted/evals/compare36-devstral-r3.json traces/out/devstral --live --max-round 1
```

The eval JSON files pin Keel to fc1def94 and have `repetitions: 3` (Devstral was run with `--max-round 1`). Full drive script: `traces/36tasks/drive2.sh`.

---

## Exploratory: check accuracy and cost

**This section was not pre-registered.** It was added after the main results were observed, in response to a finding that visible checks stopped many runs whose answers the hidden grader would have accepted. It uses the same finished runs with no new model calls.

### What happened to runs the checks blocked

The report.md files record whether each stopped run would have passed hidden checks (the "of those, right" column).

| Model | Setup | Stopped by checks | Of those: passed hidden | Of those: failed hidden | Ended step/time limit | Repairs made |
|---|---|---|---|---|---|---|
| qwen3-coder | checks-only | 84/102 | 63/102 (75%) | 21/102 | 1/102 | — |
| qwen3-coder | checks-and-repair | 50/102 | 49/102 (98%) | 1/102 | 23/102 | 130 |
| gpt-oss | checks-only | 73/102 | 65/102 (89%) | 8/102 | 1/102 | — |
| gpt-oss | checks-and-repair | 22/102 | 21/102 (95%) | 1/102 | 48/102 | 193 |
| devstral | checks-only | 34/34 | 1/34 (3%) | 33/34 | 0/34 | — |
| devstral | checks-and-repair | 32/34 | 2/34 (6%) | 30/34 | 0/34 | 35 |

For Qwen and GPT-OSS, 75–98% of the runs stopped by visible checks would have been accepted by the hidden grader. For Devstral, only 3–6%: the checks stopped runs whose answers were genuinely wrong.

The divergence between models is sharp. For GPT-OSS in checks-only mode, 65 of the 73 stops were false rejections (89%). Repair mode partially recovered from this: of the 73 stops in checks-only, 48 became step_limit or time_limit exits in checks-and-repair (the model attempted repair but ran out of budget), and 22 ended in final verification_failed (of which 21 were false rejections). Four runs that checks-and-repair stopped eventually passed, accounting for most of the +4 pp lift over checks-only.

The pattern differs by task group. On the original 8 tasks, visible checks were largely accurate: check stops for Qwen (10 stops in checks-only) produced mostly true positives (Qwen checks-only 41.7% vs bare 33.3%). On the new 26 tasks, nearly all stops were false rejections (checks-only 9% from 87–90% in observe mode).

### Cost per false finish avoided

Visible checks cut false finishes sharply. This table shows the extra token and time cost per false finish avoided, comparing checks-only to no-checks.

| Model | False finishes avoided (no-checks → checks-only) | Passes lost | Extra mean tokens/run | Extra mean seconds/run | Cost per false finish avoided (tok / s) |
|---|---|---|---|---|---|
| qwen3-coder | 25 | 60 | +1,116 | −2 | 4,547 / −8 |
| gpt-oss | 11 | 62 | +721 | +1 | 6,681 / +9 |
| devstral | 32 | 2 | −1,340 | −10 | — / — |

The token and time overhead of checks-only over observe mode is small (under 2,000 tokens per run, under 2 seconds). The dominant cost is not in tokens or time but in pass rate: for Qwen and GPT-OSS, 60–62 passes are lost for every 11–25 false finishes avoided. For Devstral, checks avoided 32 false finishes while costing only 2 passes, at a small token saving (checks exited early instead of letting the model finish).

For the checks-and-repair comparison to no-checks (Qwen: −52 pp; GPT-OSS: −57 pp): repair recovered 7 pp for Qwen and 4 pp for GPT-OSS on average, at a cost of roughly 90,000–120,000 extra tokens per run. That is a 3–9× multiplier over observe mode with no net pass-rate gain on the full 34-task set.

### Cross-model differences

The key distinction between models:

- **Qwen3-Coder**: harness in observe mode makes no detectable difference to pass rate (bare vs no-checks: −1 pp, p=1.000). Visible checks have high false rejection rates on the new tasks (75–98% of stopped runs would have passed), dramatically reducing pass rate.
- **GPT-OSS**: harness in observe mode improves pass rate (+18 pp, p=0.008). Visible checks have an even higher false rejection rate (89–95%), and repair loops end in step/time limits rather than final verdicts for nearly half the affected runs.
- **Devstral**: both the harness and checks have no detectable effect on pass rate because the model almost never produces a correct solution regardless of setup. Checks are accurate for Devstral (3–6% false rejection rate) because the model's answers are almost always wrong.

The implication is that check accuracy depends on model capability. For models that frequently produce correct answers, visible checks written to detect common mistakes may reject more good answers than bad ones. The original 8 tasks show a better calibration, but across 26 new tasks the false rejection rate was 75–89%.

This study does not isolate the source of false rejections. Likely causes include checks that are stricter than the hidden grader (e.g., enforcing style that the grader ignores), checks that test intermediate states rather than final output, or checks written for a narrower solution space than the models explore. Investigating this would require reading per-run evidence files, which was not done here.
