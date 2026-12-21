# Completion policy trial 1

On four short exact-output tasks, Qwen4 gave the correct draft in all 32 runs. Accepting the first answer and preserving its format each kept all eight answers correct. The default request for a summary and the self-review instruction each kept two. Only the JSON task passed under all four policies.

| Policy | Exact drafts | Forward final | Reverse final | Input tokens | Output tokens |
| --- | ---: | ---: | ---: | ---: | ---: |
| none | 8/8 | 4/4 | 4/4 | 8,912 | 730 |
| summary | 8/8 | 1/4 | 1/4 | 18,244 | 1,246 |
| preserve_format | 8/8 | 4/4 | 4/4 | 18,244 | 874 |
| self_review | 8/8 | 1/4 | 1/4 | 18,228 | 2,948 |

For example, the status task asked for just the numeric HTTP code. In the forward summary run, the draft was `201`. The final answer expanded to “The HTTP response status code was 201 Created. The task is complete.” Three self-review attempts requested shell commands on tasks that prohibited tools. The guard stopped those calls before execution. Token counts are provider totals across both passes, including failed attempts. Input totals include cached context.

## Protocol and records

The [runner](../../completion.ts) used native Keel tools and local Ollama 0.40.25 with `qwen4:35b-a3b`, temperature zero and a 768-token response cap. The four new tasks asked for a number, a JavaScript slice, a branch verdict and a JSON object. The first pass rotated policy order across tasks. The second reversed the entire schedule. The grader trimmed outer whitespace and required an exact answer and normal termination. Each pass recorded a model digest, schedule, feature flags and per-trial harness source hash.

- [Forward protocol](forward/protocol.json) and [16 outcomes](forward/results.jsonl)
- [Reverse protocol](reverse/protocol.json) and [16 outcomes](reverse/results.jsonl)
- [Reproduction commands](../../README.md#completion-experiments)

The two source hashes differ. Between passes, the harness corrected mode selection for callers using the text adapter with default flags and migrated legacy text checkpoint state. Both passes used an explicit native adapter and fresh sessions. The four task-level pass patterns agreed across orders. These are repeats on four distinct tasks, with no evidence here about harder coding tasks that require corrections. The simple tasks gave self-review no incorrect draft to improve. Do not infer a general model ranking or a default policy from this sample.

## Earlier paired pilot

The [pilot rows](pilot.csv) cover three tasks with search, instructions or self-review toggled, two conditions per model. Muse Glimmer 30B produced 5/6 exact drafts and 0/6 exact finals. Qwen4 produced 6/6 and 0/6. GPT-6.2 Sol produced 6/6 and 6/6 through a Codex wrapper with additional instructions and separate token accounting. The exploratory confirmation probe selected eight Ollama cases with right drafts and wrong final formatting. Changing the final request to preserve format recovered 8/8. These post-hoc retries are excluded from the table above.
