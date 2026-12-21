# First eval-driven changes

[Trial records](trials.csv) include the failures. Each row has the source hash, comparison contract, counters, runtime, outcome, failed checks and tool turns. Local raw reports are in traces/<experiment>. Model calls used Ollama qwen3-coder:30b, digest `06c1097efce0431c2045fe7b2e5108366e43bee1b4603a7aded8f21689e90bca`, temperature 0, 768 generation tokens, native tools and an 8192-token harness context. Repetitions of a prompt measure repeatability. They are correlated, and timing is sensitive to load.

## Working memory

[Recall](../../recall.json) writes four facts, updates the oldest and then reads a file. With equal lexical relevance, the model should see the latest write among the three injected facts. The prior Map kept the first insertion position on overwrite. Moving the updated key to the end fixed both scripted conditions (0/2 to 2/2). In both live conditions the updated fact appeared after the fix. Both live tasks still failed because Qwen batched the entire sequence into a single turn. Keep that failure separate from context correctness.

For the recall and core experiments index 0 means no confirmation and index 1 means preserve_format. The [core pilot](../../suite.json) passed 1/4 overall. Both edits produced correct bytes. Confirmation expanded DONE into prose on one. The advisory self-judge approved both edits on minimality, illustrating why a review rubric cannot replace exact grading.

## When the model prints a tool request

The core read task exposed a response ending with a function tag and a closing tool_call but missing its opening wrapper. No tool ran. Keel now has an opt-in invalid_tool_call retry. It never executes textual calls. A corrected native call passes through the normal tool and budget checks. A repeated malformed request stops when the recovery budget is exhausted.

For [paired retry](../../retry-live.json) and [held-out prompts](../../read-holdout.json), index 0 disables recovery and index 1 allows one retry. Completion confirmation is off in both conditions. The reference and candidate were run in seeded order within each pair.

| Experiment | Off | On | Change tested |
|---|---:|---:|---|
| retry-qwen | 0/2 | 1/2 | Generic hint after malformed message |
| retry-replication | 0/8 | 0/8 | Same hint repeated |
| retry-clean | 0/8 | 0/8 | Omit malformed message and ask for native call |
| retry-wrapper | 0/8 | 8/8 | Explain the missing opening marker |
| retry-final | 0/8 | 8/8 | Only intervene when opening marker absent |
| holdout-live | 2/6 | 6/6 | Three new read prompts, twice each |

On the held-out prompts, four failures became passes and two passes were preserved. The count task needed no retry. The six runs used 16 requests and 9,722 reported tokens with recovery versus 8 requests and 4,664 tokens without it. This includes the cost of actually reading the file. The three prompts test the same operation. These data do not justify enabling recovery globally.

Reproduce with fresh paths from the repository root.

```sh
npm run eval:suite -- eval/retry-live.json traces/repeat-read --live --model qwen3-coder:30b --repeat 8
npm run eval:suite -- eval/read-holdout.json traces/repeat-held --live --model qwen3-coder:30b --repeat 2
```

The next study should use additional models, multiple tool families and negative cases where the task asks for literal markup. Treat these three prompts as development data from now on.
