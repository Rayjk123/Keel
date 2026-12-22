# Targeted evals

Small coding tasks that answer one question about Keel at a time, such as which reply format helps a model finish more work.

Each run puts Keel and one task in a throwaway Docker container with no network. Model requests pass through the runner outside, which saves every raw reply. Hidden checks then grade the files in a second container, so the model never sees them.

## Try it

You need Docker and Node 22.18 or later. These commands use scripted replies, so they are free and need no model.

```sh
npm run eval:targeted -- --check-tasks
npm run eval:targeted -- eval/targeted/evals/format.json traces/format
npm run eval:targeted -- eval/targeted/evals/pairs.json traces/pairs
```

Read `report.md` in the output folder first. Each run also keeps the raw replies, Keel's own log, the check output, the trace and the final files under `runs/`.

## The evals

| File | Question |
|---|---|
| `probe.json` | What does a model write when its replies are rejected? Three requests per task. |
| `format.json` | Does one bash block per reply, a bash tool, or the full tool set finish more tasks? |
| `pairs.json` | Does any pair of settings break Keel? |

`pairs.json` tries every allowed pair of values across all of Keel's settings in about 20 runs. A test fails when a new setting is missing from it, so coverage grows with the features.

## Use a real model

Name the models on the command line and add `--live`.

```sh
npm run eval:targeted -- eval/targeted/evals/probe.json traces/probe --live --model ollama/gpt-oss:20b
```

Local models run one at a time, and only when Ollama has nothing else loaded. Hosted models also need `--hosted`, `EVAL_BASE_URL`, `prices` and `maxSpendUsd` in the eval file. The runner stops before a request that could pass the cap. Add `--resume` to continue a stopped run.

## Read a verdict

A task counts once, however many times it was repeated. The verdict asks whether the difference between two setups holds across tasks, and allows for how many comparisons were made. A comparison with missing runs is marked incomplete.

Only comparisons listed in `compare` before the run get a verdict. A full sweep of two settings with two values each also reports whether they help more together than apart. A `pairs` run looks for breakage and gives no verdict.

## Add an eval

Copy a file in `evals/`. Use `setups` to name each setup, or `sweep` to list values for each setting. Print the plan before running it:

```sh
npm run eval:targeted -- eval/targeted/evals/format.json --plan
```

`null` leaves a setting unset. Two setups that turn out the same are refused.

## Add a task

Make a folder in `tasks/`:

| Path | Contents |
|---|---|
| `task.json` | The kind, the split, the prompt and the files a run may change |
| `files/` | What the model starts with |
| `hidden/` | `check.mjs` or `check.py`. It gets a token and must print `checks passed TOKEN` as its last line |
| `solution/` | A correct answer |
| `wrong/` | A likely wrong answer that the checks must catch |

Then run `npm run eval:targeted -- --check-tasks NAME`. It confirms that the starting files fail, the solution passes and the wrong answer fails.

Tasks with the split `held` stay out of everyday runs. Keep them for confirming a winner, and pass `--held` to use them.
