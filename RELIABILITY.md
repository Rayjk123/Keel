# Running Keel with model profiles

Run these commands in the Keel checkout. Live tasks can edit files and execute commands with your permissions. Use a disposable workspace for unfamiliar tasks. Load trusted profiles only. A profile can select the endpoint receiving your API key and run a local verifier.

```sh
node agent.ts --config profiles/qwen.json "Explain package.json"
node agent.ts --config profiles/devstral.json "Explain package.json"
node agent.ts --config profiles/gpt-oss.json --disable-features reasoning_replay "Explain package.json"
```

The starter profiles use local Ollama, metrics traces, 60 steps, 80 model attempts, 100 tool calls and 15 minutes. GPT-OSS has reasoning replay enabled. Qwen and Devstral disable it. These are starting hypotheses. For a paired experiment, hold the task, model, verifier and initial workspace fixed. Change one switch and repeat both conditions in fresh workspaces.

## Write a profile

Only an explicit `--config` loads JSON. Unknown keys and invalid types fail early. All 12 switches in [the registry](features/index.ts) default on. For replay, recorded switches supply the starting values. Profile values override these defaults. Environment variables then override the profile and `--disable-features` runs last. Use `FEATURES=none,+native_tools` to reset the switch set. To isolate profiles, clear inherited overrides including `MODEL`, `BASE_URL`, `FEATURES`, `MAX_STEPS`, `CONTEXT_WINDOW`, `EFFORT` and `TRACE`. Supply credentials through `API_KEY`.

This example assumes a trusted project with an npm test script. Remove `verify` to leave completion unverified.

```json
{
  "model": "qwen3-coder:30b",
  "baseUrl": "http://127.0.0.1:11434/v1",
  "trace": "metrics",
  "features": { "reasoning_replay": false, "progress_detection": true },
  "maxSteps": 40,
  "loopRepeats": 4,
  "staleSteps": 8,
  "limits": { "requests": 60, "tools": 80, "milliseconds": 600000, "tokens": 100000 },
  "verify": ["npm", "test"]
}
```

Optional `contextWindow` overrides discovery in tokens. `effort` sets reasoning effort. Trace levels are `off`, `metrics` and `full`. See [observability](OBSERVABILITY.md) for privacy and collection details.

## What the switches do

| Switch                    | Behavior when enabled                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `time_awareness`          | Inject a time note when about half the `timeBudgetMs` has elapsed, and a wrap-up note at 80%. Without a budget, show elapsed time at 1 minute and then at doubling intervals. Never affects when Keel stops; set `timeBudgetMs` (or `TIME_BUDGET_MS`) to give the model something to track.                                                                                       |
| `starting_snapshot`       | Inject a size-capped view of the working folder and available tools at the start of every task.                                                                                                                                                                                                                                                                                   |
| `check_before_finishing`  | Once per task, when the model first claims done, ask it to re-read the original requirements, test each one, and fix what fails before submitting. Works with all completion policies.                                                                                                                                                                                            |
| `change_of_approach`      | When loop or no-progress detection would stop the run, tell the model what it is repeating and ask for a different approach, naming the repeated tool call. Fires up to two times before halting normally.                                                                                                                                                                        |
| `early_draft`             | At step 2, ask the model to produce a rough first draft of the required output so it can improve it iteratively rather than starting from scratch at the end.                                                                                                                                                                                                                     |
| `interactive_bash`        | Add `bash_background`, `bash_read`, `bash_send` and `bash_stop` tools so the model can start long-lived processes (dev servers, test watchers), stream their output turn by turn, send input, and stop them. Processes are killed when the session ends. Requires `native_tools`.                                                                                                 |
| `image_view`              | Add a `view_image` tool so the model can read and interpret image files from the working directory. The image is encoded as base64 and delivered to the model as a vision content block. Supported: JPEG, PNG, GIF, WebP, BMP, up to 5 MiB. Requires `native_tools`.                                                                                                              |
| `loop_detection`          | Stop after `loopRepeats` identical cycles of one to three tool turns, including their arguments and results. Default 4, minimum 2.                                                                                                                                                                                                                                                |
| `progress_detection`      | Stop after `staleSteps` consecutive turns with previously seen tool observations. Default 8. Distinct successful write, edit and patch operations count as progress.                                                                                                                                                                                                              |
| `execution_budgets`       | Enforce supplied limits. Reject an entire tool batch if it exceeds the remaining allowance. Model attempts include retries and summaries.                                                                                                                                                                                                                                         |
| `completion_verification` | After the agent claims completion, run the supplied executable and arguments directly. Standard input gets one JSON object with answer, tools and requests. Exit 0 passes. Timeout is 120 seconds or the remaining run time, whichever is shorter.                                                                                                                                |
| `checkpoints`             | Enable explicit checkpoint and resume files.                                                                                                                                                                                                                                                                                                                                      |
| `cancellation`            | Handle SIGINT, SIGTERM or an API abort signal during model calls, retry waits and subprocesses. On POSIX the shell group is killed. Synchronous file operations can finish before cancellation.                                                                                                                                                                                   |
| `adaptive_retry`          | Retry transient transport errors, HTTP 408, 429 and server failures up to three times. A tool call the server could not parse is not resent. Whatever this switch says, Keel tells the model what was wrong and lets it try again, up to four times in a row. Exponential backoff honors Retry-After up to 60 seconds. Disabling restores linear waits and ordinary 408 handling. |

The original switches remain `native_tools`, `streaming`, `reasoning_replay`, `cut_off_retry` and `context_management`. Loop and progress checks are heuristics. Polling or commands with identical acknowledgments can stop early. Changing output can hide a loop.

Token limits count provider-reported input plus output. For an estimated dollar cap, set `costUsd`, `inputUsdPerMillion` and `outputUsdPerMillion` together in `limits`. Rates are positive and omit cache discounts. A reply can exceed the cap before Keel sees its usage. Missing counts stop budgeted runs that require them. Budgeting is local to each run and is unsuitable as a billing guarantee.

## Record, replay and inject failures

Choose one state flag per invocation. Store recordings and checkpoints privately. They can contain source, tasks, commands and secrets in tool output. Separate reasoning fields are omitted. Recordings are written at shutdown and may be incomplete after a crash.

```sh
mkdir -p .keel-private
node agent.ts --config profiles/qwen.json --record .keel-private/read.json "Explain package.json"
node agent.ts --replay .keel-private/read.json
node agent.ts --replay fixtures/retry.json
```

Replay feeds saved replies and tool results through the adapters without contacting a model, discovering a window online, executing a tool or running a verifier. A changed task or mismatched tool call stops replay. This tests how Keel handles a fixed exchange. To measure a model's response to a feature change, run a fresh live task. Timing, raw streaming packets, private reasoning and every compaction decision are outside replay fidelity.

Copy [the synthetic fixture](fixtures/retry.json) and change its first entry to `{"kind":"fault","fault":"broken_stream"}` to simulate truncation. Other fault values include `disconnect`, `timeout` and `malformed`. A tool entry can supply `error: true` and an error message as its output.

## Resume safely

```sh
mkdir -p .keel-private
MAX_STEPS=1 node agent.ts --config profiles/qwen.json --checkpoint .keel-private/task.json "Read and explain package.json"
MAX_STEPS=20 node agent.ts --config profiles/qwen.json --resume .keel-private/task.json "Read and explain package.json"
```

Use a new path for each task and one writer per checkpoint. Keep the working directory, task, model and switches identical. The step cap is cumulative. Keel restores conversation history, usage, counters and progress history. A fresh process starts a new time allowance and resets context management stages and file edit permissions. Read existing files again before editing. A checkpoint cannot roll back the filesystem. Inspect the workspace manually if an interrupted tool left the checkpoint busy. Keel refuses to replay that batch. A model completion consumes the checkpoint even if verification subsequently fails.

## Diagnose a run

`execute()` returns output, termination, classification, verification and usage. Classifications distinguish provider, protocol, budget, agent behavior, verification, cancellation and harness failures. Startup errors such as invalid profiles may occur before a trace exists. CLI exit codes are 0 for normal completion, 1 for a controlled stop, 130 for handled cancellation and 2 for setup or uncaught errors. A zero exit with no verifier is unverified.

Run `npm test`, `npm run typecheck` and `python3 -B -m unittest discover -s bench -p 'test*.py'` for offline checks. For the guarded local exercise run `npm run check:profiles` or `npm run check:profiles -- gpt-oss`. The models must already be installed. Use `npm run traces -- traces/profile-smoke` and open `traces/index.html`. Filter the timeline by **Guard**, inspect **Features**, then use **Compare runs**.
