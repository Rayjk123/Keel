# Keel reliability report

December 20, 2026 · Local branch `reliability` · Based on `main` at `9d90cd62`

**Eight of nine live Ollama runs passed an independent check.** All nine read the requested file. One GPT-OSS run failed the final answer check. Counting tool use alone would have scored that run as successful.

## What shipped on the branch

The five reliability improvements cover offline trajectory replay, fault injection, feature interaction testing, loop and stalled progress detection, and automatic failure classification. The five additional priorities are execution budgets, independent completion verification, checkpoint and resume, cancellation and adaptive retries.

Three [model profiles](profiles/) configure the CLI. Each of the 12 runtime switches can be varied separately. The profiles differ primarily in reasoning replay. Their settings are provisional. The branch has not been merged or pushed.

## Live checks

The repeated task asked each model to read a synthetic report and repeat its identifier and verdict through the final confirmation. Only reads of that file were allowed. The independent check required a tool call and both expected strings in the final response. Each trial had six steps, eight request attempts, five tool calls and three minutes available.

| Ollama model    | Passed | Model requests per run | Median output tokens per run |
| --------------- | -----: | ---------------------: | ---------------------------: |
| Qwen3-Coder 30B |    3/3 |                      3 |                           89 |
| Devstral 24B    |    3/3 |                    3–4 |                           93 |
| GPT-OSS 20B     |    2/3 |                      3 |                          219 |

An earlier three-run pilot used a different prompt and an external result check. Devstral passed. Qwen skipped the read and GPT-OSS read the file but missed the answer requirement. Those runs appear as unverified in the viewer. They are excluded from the table. All 12 traces recorded completely.

The small sample tests file reading and answer retention. It does not establish an optimal profile, compare coding quality or test long-context compaction under live load. There was no Terra run or large parallel load test in this batch. A useful next experiment would vary reasoning replay alone on identical multi-step coding tasks with independent tests and fresh workspaces. Measure verified passes, requests, tokens and duration for each paired trial.

## Regression checks

| Check                    | Result                                                                                                                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Node 22.18.0 and 24.22.3 | 284 passed on each, zero skipped                                                                                               |
| Python benchmark tests   | 43 passed                                                                                                                      |
| TypeScript               | Passed                                                                                                                         |
| Switch interactions      | All 4,096 masks completed an offline model and tool exchange across native and text modes                                      |
| Browser                  | Headless Chromium displayed progress and verification events, feature activity and side-by-side comparison without page errors |

The matrix checks wiring. Targeted tests separately cover retry faults, malformed responses, budget exhaustion, cancellation, verifier failures, checkpoint mismatches, interrupted commands and cross-run file permissions. Replay substitutes prior observations and skips verification. A token or cost limit can be crossed by an in-flight reply. A checkpoint cannot restore files or safely retry an interrupted tool.

## Try it

From the reliability checkout, run the offline fixture or a local profile.

```sh
node agent.ts --replay fixtures/retry.json
node agent.ts --config profiles/qwen.json "Explain package.json"
npm run check:profiles
npm run traces -- traces/profile-smoke
```

Open `traces/index.html` locally. The generated viewer and live traces stay outside Git. See [the operating guide](RELIABILITY.md) for configuration, safe recovery and verification.
