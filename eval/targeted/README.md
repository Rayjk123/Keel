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

| File            | Question                                                                             |
| --------------- | ------------------------------------------------------------------------------------ |
| `probe.json`    | What does a model write when its replies are rejected? Three requests per task.      |
| `format.json`   | Does one bash block per reply, a bash tool, or the full tool set finish more tasks?  |
| `checks.json`   | Do a project's own checks help, and does it help to send failures back to the model? |
| `versions.json` | Did a change to Keel make it better or worse?                                        |
| `pairs.json`    | Does any pair of settings break Keel?                                                |

`pairs.json` tries every allowed pair of values across all of Keel's settings in about 20 runs. A test fails when a new setting is missing from it, so coverage grows with the features.

## Use a real model

Name the models on the command line and add `--live`.

```sh
npm run eval:targeted -- eval/targeted/evals/probe.json traces/probe --live --model ollama/gpt-oss:20b
```

Local models run one at a time, and only when Ollama has nothing else loaded. Hosted models also need `--hosted`, `EVAL_BASE_URL`, `prices` and `maxSpendUsd` in the eval file. Before each request the runner saves a high estimate of its cost, and stops when that could pass the cap. A provider that bills more input than was sent could still go over by part of one request, so set a limit with the provider too. Add `--resume` to continue a stopped run.

## Read a verdict

A task counts once, however many times it was repeated. The verdict asks whether the difference between two setups holds across tasks, and allows for how many comparisons were made. A comparison with missing runs is marked incomplete.

Only comparisons listed in `compare` before the run get a verdict. A full sweep of two settings with two values each also reports whether they help more together than apart. A `pairs` run looks for breakage and gives no verdict.

Lost runs, such as a provider outage, are listed apart and tried again with `--resume`. A model that overflows its context window or writes a broken tool call has failed the task.

## Compare two versions of Keel

`versions.json` runs the same tasks on an older Keel and on the files in front of you, in mixed order.

```sh
npm run eval:targeted -- eval/targeted/evals/versions.json traces/my-change --live --model ollama/gpt-oss:20b
```

It compares with `origin/main`. Use `--before` and `--after` to name other commits, tags or branches. In your own eval file, `"keel"` in a setup does the same.

The report says better, worse or no clear difference. Its last column is the smallest real gain the run would usually have noticed. With 8 tasks and 3 repeats that is about 50 points, so "no clear difference" does not mean the change did nothing.

## Compare a project's checks

A setup can add `"checks"` to give each task a [verification graph](../../VERIFICATION.md) made from the task's visible checks.

| Value     | What happens when the model submits                                          |
| --------- | ---------------------------------------------------------------------------- |
| `observe` | The checks run and are recorded. The model is not told and the answer stands |
| `stop`    | A failed check ends the run                                                  |
| `repair`  | A failed check goes back to the model, up to three times                     |

The hidden checks still decide what passed. The report also counts answers that were finished but wrong, which is what a check that only stops can reduce.

## What it does not measure

- Replies are never streamed, so setups that differ in streaming can only be in a `pairs` run. The same goes for switching off Keel's own limits.
- `format.json` compares the formats as Keel ships them. A bash block keeps the end of output over 10,000 characters, and the native tool keeps the start and the end. The native tool can also ask for up to 10 minutes per command where a block gets 2, and a block run spends one command on finishing. The tasks are small and the limits are wide enough that none of these should matter, but check a surprising result against them.
- The checks load the model's code, so they catch honest mistakes and not code written to cheat the grader. Read the saved files before trusting a surprising result.

## Add an eval

Copy a file in `evals/`. Use `setups` to name each setup, or `sweep` to list values for each setting. Print the plan before running it:

```sh
npm run eval:targeted -- eval/targeted/evals/format.json --plan
```

`null` leaves a setting unset. Two setups that turn out the same are refused.

## Add a task

Make a folder in `tasks/`:

| Path        | Contents                                                                                                              |
| ----------- | --------------------------------------------------------------------------------------------------------------------- |
| `task.json` | The kind, the split, the prompt and the files a run may change                                                        |
| `files/`    | What the model starts with                                                                                            |
| `hidden/`   | `check.mjs` or `check.py`. It gets a token and must print `checks passed TOKEN` as its last line                      |
| `checks/`   | Optional visible checks, `check.mjs` or `check.py`, written only from what the prompt and the code's comments ask for |
| `solution/` | A correct answer                                                                                                      |
| `wrong/`    | A likely wrong answer that the checks must catch                                                                      |

Then run `npm run eval:targeted -- --check-tasks NAME`. It confirms that the starting files fail, the solution passes and the wrong answer fails. Visible checks must fail the starting files and pass the solution too.

Tasks with the split `held` stay out of everyday runs. Keep them for confirming a winner, and pass `--held` to use them.
