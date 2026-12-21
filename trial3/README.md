# Trial 3: the fixed harness, with reasoning replay and streaming

Trial 3 is the baseline for measuring harness capabilities. It reruns the three local Ollama models from Trials 1 and 2 in both harnesses on one commit, after fixing harness bugs that made the earlier scores measure Keel's limits more than the models. Later trials each switch one feature off, or add one, against it.

Its runs are in `runs/trial-3-text-and-bash/` (text harness) and `runs/trial-3-native-tools/` (native tools). Each run is one model and one harness, scored on the same 10 tasks from each of Terminal-Bench 4.0, Terminal-Bench 4.1, Terminal-Bench 2.0, Aider Polyglot and SWE-bench Lite, out of 50.

## Recovered partial results

The [task records](partial-results.json) come from running the repository summarizer over the local text run artifacts. The original aggregate scoreboard was incomplete. These counts cover 104 finished tasks out of 300 planned across both harnesses. Unfinished tasks remain null. No native run artifacts were found in this checkout.

| Text model | Passed | Finished | Planned |
| --- | ---: | ---: | ---: |
| Qwen3 Coder 30B | 4 | 50 | 50 |
| GPT-OSS 20B | 0 | 50 | 50 |
| Devstral 24B | 0 | 4 | 50 |

Qwen3 passed two Terminal-Bench 2.0 and two Aider tasks. The summarizer classified 34 GPT-OSS outcomes as unusable replies. These scores include protocol and harness failures. The run manifests identify commit `441531bf`, which differs from the source snapshot reference below.

## Harness

The harness is commit `4057bfa`, with every feature in `features.ts` on. The text-harness runs set `KEEL_FEATURES=-native_tools`; the native runs leave it unset. Each manifest records the commit it ran from and every feature switch. `source/` is a snapshot of that commit's harness, benchmark scripts and tests, and each run's `agent_ts_sha256`, `tools_ts_sha256` and `features_ts_sha256` match the files in `source/`.

The models run on Ollama on the machine the manifest describes, with Ollama's own context window of 32,768 tokens per request and two requests at a time.

## What changed from Trials 1 and 2

Trial 3 bundles these changes, so its scores can't be split between them. The bug fixes are what make it a fair baseline; reasoning replay and streaming were added so every later trial starts from them, and each can now be switched off to measure it.

| Change | Trials 1 and 2 | Trial 3 |
|---|---|---|
| A reply cut off at the output limit | Text: counted as a reply without a command. Native: taken as the model finishing | Not run. Keel tells the model it was cut off and to reply more briefly (`cut_off_retry`) |
| Model replies per task | 50 | 200 |
| Format tokens in a tool name, such as `bash<\|channel\|>analysis` | Replayed as is | Cut at the first `<`, quote or space |
| Reasoning | Dropped after each reply | Sent back unchanged with its reply on every later turn (`reasoning_replay`) |
| Streaming | None: a reply that hadn't finished within 10 minutes failed | Every reply streams, and fails only after 5 minutes with no data (`streaming`) |
| Harness commit | Separate commits per harness | One commit for both |
| Terminal-Bench 4.1 | Not run | Run next to 4.0 on the same 10 tasks |

Trial 3 also records what each task used: model calls, input tokens, output tokens, cache reads and wall time.

## Models

| Model | Ollama tag |
|---|---|
| Qwen3 Coder 30B | `qwen3-coder:30b` |
| GPT-OSS 20B | `gpt-oss:20b` |
| Devstral 24B | `devstral:24b` |

Each model runs once in each harness at default effort, so six runs in all.

## Known limits

- Keel never trims old tool output or replayed reasoning, so long tasks grow toward the 32,768-token window. Past it, Ollama drops the start of the request without saying so. Context management is left to Trial 4.
- Each configuration runs once, so differences of a task or two between runs are within noise.

## Running it

```
KEEL_FEATURES=-native_tools TRIAL=trial-3-text-and-bash MODELS="ollama/qwen3-coder:30b ollama/gpt-oss:20b ollama/devstral:24b" bench/baseline.sh
TRIAL=trial-3-native-tools MODELS="ollama/qwen3-coder:30b ollama/gpt-oss:20b ollama/devstral:24b" bench/baseline.sh
```

## Files

The run manifests are in `manifests/`. Verify the archived files from this directory with `shasum -a 256 -c SHA256SUMS`.
