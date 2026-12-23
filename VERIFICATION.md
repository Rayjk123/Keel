# Verification graphs

Tell Keel how your project decides that work is done. You draw the checks as a graph in a JSON file, and Keel walks it each time the model submits an answer. A failed check can send the model back to fix its work, up to a limit you set. If the graph does not end in success, the run stops with a failure instead of calling the work finished.

It is off by default. `testCommand` with `test_feedback`, and `verify`, still work as before.

## Try it

Save this as `checks.json` in your project:

```json
{
  "version": 1,
  "entry": "tests",
  "required": ["tests"],
  "nodes": {
    "tests": {
      "type": "command",
      "argv": ["npm", "test"],
      "on": { "pass": "done", "fail": "repair" }
    },
    "repair": { "type": "repair", "on": { "changed": "tests" } },
    "done": { "type": "success" }
  }
}
```

Check it without a model, from your project's folder. `--run` also runs the checks once there.

```sh
npm --prefix ~/path/to/Keel run graph -- checks.json --run
```

Then use it for a task:

```sh
node ~/path/to/Keel/agent.ts --config ~/path/to/Keel/profiles/sonnet-claude-code.json --graph checks.json "Fix the date parser"
```

A profile can turn it on instead, with a path relative to the profile or with the graph written inline. A profile never picks up a graph from the project you happen to open, because that would let the project choose which commands run. Use `--graph` for a graph the project keeps. Benchmark profiles need the graph inline.

```json
{
  "features": { "verification_graph": { "control": "harness" } },
  "verificationGraph": "my-checks.json"
}
```

There are [six examples](examples/verification/README.md) for different kinds of project.

## See it in a browser

Run this in your project's folder, then open the address it prints.

```sh
npm --prefix ~/path/to/Keel run graph:view
```

- **Graph** draws a graph and lets you edit it. It tells you at once if Keel would refuse the graph. **Generate for this project** makes a first graph from the checks it finds in `package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod` or a `Makefile`. No model is involved, so read the commands before you save.
- **Runs** replays recorded runs one step at a time: which check failed, what it printed, what the model changed and why the run stopped. Record a run with `TRACE=full`. With `TRACE=metrics` you still get the path, without output, file names or reasons.

The page never runs a check. It reads traces from `traces/` in that folder, or from the folder you give with `--traces`. Only your computer can reach it, and it saves only graph files inside the project.

## Nodes

| Type      | What it does                                                            | Edges                                                                                                                            |
| --------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `command` | Runs one program with fixed arguments, or [a reviewer](#add-a-reviewer) | `pass` and `fail` are required. `timeout` follows `fail` unless it has its own edge. `error` stops the run unless it has an edge |
| `branch`  | Picks a way without running anything                                    | `matched`, `unmatched`                                                                                                           |
| `repair`  | Sends the failures to the model and waits for its next submission       | `changed` is required. `unchanged` and `exhausted` stop the run unless they have edges                                           |
| `success` | Accepts the work if the evidence supports it                            |                                                                                                                                  |
| `failure` | Stops the run, with an optional `message`                               |                                                                                                                                  |

### Command settings

| Setting          | Meaning                                                                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `argv`           | The program and its arguments. There is no shell unless you name one                                                                                                     |
| `review`         | Another model to review the change, instead of `argv`                                                                                                                    |
| `cwd`, `env`     | A folder inside the workspace, and extra environment variables                                                                                                           |
| `seconds`        | Time limit for one try, 300 by default and 600 for a reviewer                                                                                                            |
| `retry`          | `{ "on": ["timeout"], "max": 1 }` runs the same check again before taking an edge. If it changed any files, it is not retried. A pass after a retry is recorded as flaky |
| `exits`          | Names for exit codes, such as `{ "5": "no_tests" }`. Each name needs an edge                                                                                             |
| `result: "json"` | The program prints `{ "outcome", "state", "feedback" }`, all optional. List any extra outcome names in `outcomes`. It cannot report `pass` with a failing exit code      |
| `private`        | The model never sees this check's name, output or result. A graph where its failure could lead to a repair is rejected, and it cannot set shared state                   |
| `advisory`       | A failure does not block success                                                                                                                                         |

Every command receives JSON on standard input with the `task`, the model's `answer`, the `changed` files, the `revision`, the number of `repairs` and the shared `state`. This is how to add a check that Keel does not know about: a script of your own or a browser test.

Exit codes 126 and 127 mean a program could not run, so they count as `error`, not `fail`.

### Branch conditions

All the conditions in `when` must hold.

| Condition | Holds when                                                                                                                                                                          |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `changed` | A file changed in this run matches one of these patterns. `*` stays in one folder, `**` crosses folders and `{ts,tsx}` matches either. Patterns that could never match are rejected |
| `failed`  | The last result of any of these checks was not a pass                                                                                                                               |
| `state`   | The shared state has these values. A value lasts until its check runs again or a repair changes files                                                                               |
| `repairs` | At least this many repairs have been used                                                                                                                                           |

## Add a reviewer

Tests can pass on a bad change. A reviewer is a second model that tries to break the change before Keel accepts it. Give a `command` node `review` instead of `argv`:

```json
"review": {
  "type": "command",
  "review": { "model": "claude-sonnet-5-6", "connection": "claude-code", "effort": "medium" },
  "on": { "pass": "done", "fail": "repair" }
}
```

Put it after your tests, so it only sees work that passes them. [model-review.json](examples/verification/model-review.json) is a full graph. In `graph:view`, choose **Reviewer** under **Add a step**.

Edits that were there before the run started are not counted as part of the change. The reviewer gets the request, the author's answer, the diff and the changed files. It works in a temporary copy of the project, where it can write and run its own tests, and ends with a verdict. A rejection must name a case that goes wrong, and that goes to the author with the repair. The copy is then deleted.

| Setting                   | Meaning                                                 |
| ------------------------- | ------------------------------------------------------- |
| `model`                   | The reviewer's model. The only required setting         |
| `connection`, `baseUrl`   | How to reach it, as in a profile. `openai` by default   |
| `apiKeyEnv`               | The name of the environment variable that holds its key |
| `effort`, `contextWindow` | As in a profile                                         |
| `steps`                   | Most replies before it must decide, 12 by default       |
| `instructions`            | What this project wants reviewers to look for           |

- **No verdict is not a pass.** If the reviewer crashes, runs out of time or never decides, the check ends as `error` or `timeout`.
- **Your files are safe on macOS.** Its commands run in Keel's sandbox, with no network beyond localhost and no way to change your project. Elsewhere it can only read files.
- **Secrets stay behind.** Files that usually hold secrets, such as `.env` and private keys, are not copied, and neither is the Git history. The reviewer is told which files are missing. Everything else in the project may be sent to the reviewer's model.
- **Keys don't cross services.** The reviewer uses the run's own `API_KEY` only when it talks to the same service. For another one, set `apiKeyEnv`.
- **In a conversation** it judges everything no check has accepted yet, against all the requests that led to it.
- **It costs time and tokens.** Raise `limits.seconds`, because reviews count against it. The run's token and cost limits don't include the reviewer. Its use is in the run's graph summary, under `reviews`.
- **It needs a task.** `npm run graph -- --run` refuses a graph with a reviewer, because there is nothing to review.

`npm run eval:reviewer` [scores a reviewer](eval/changes/README.md) on real changes, good and bad.

## What Keel guarantees

- **Mistakes in the graph are found first.** Unknown nodes, missing edges, unreachable nodes and paths that skip every check, or a `required` one, are rejected before the model starts.
- **Success needs evidence.** Every check's last result must be a pass, except advisory ones. A failure from before a repair is dropped only when a `changed` branch then leads away from that check, and never for a `required` one. At least one pass, and every `required` check, must be for the files exactly as they are now. An edit after a check makes its result out of date.
- **It always stops.** `limits` caps `transitions` (40), `repairs` (3) and `seconds` spent in checks (900). Each check also counts as a tool call against Keel's own limits. Checks the model runs itself share a separate allowance of the same `seconds`.
- **Retry and repair are different.** A retry repeats a check on the same files. A repair needs the model to change a file, so submitting again with nothing changed stops the run.
- **Replay runs nothing.** A recording holds each result, and replaying it takes the same path. Checkpoints keep the repair count.

A run that does not succeed ends as `verification_failed`, `verification_error` (a check could not run) or `verification_limit`.

## Who runs the checks

`control` selects one of four modes, which also lets you measure what the graph is worth.

| Control   | Behavior                                                                                                                                                                                     |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `harness` | Keel walks the graph on every submission                                                                                                                                                     |
| `model`   | The model gets a `verification_graph` tool and decides when to use it. Nothing is enforced                                                                                                   |
| `hybrid`  | Both                                                                                                                                                                                         |
| `observe` | Keel walks the graph once at the end and records the result. The model is not told and the answer is accepted anyway. The checks still use up a `milliseconds` limit if the profile sets one |

Set `limits.repairs` to 0 to stop at the first failure. The result, trace and summary record what the first submission got, the final result, repairs, retries, flaky checks and time.

## Limits

- **Trust.** A graph runs commands as you. Read a project's graph before you pass it to `--graph`, and again if the model could have edited it. The model can also edit the scripts your checks call, so use a `changed` branch to catch that, as [web-app.json](examples/verification/web-app.json) does. Commands inherit Keel's environment.
- **Private checks.** Keel hides them from the conversation, but it is not a sandbox. Keep the graph and the grader outside the project if the model must not read them.
- **What counts as a change.** Keel looks at files under the folder it starts in. In a Git project it skips ignored files, so changing only an ignored file looks like no change. Outside Git, it reads every file except common dependency and cache folders.
- **Checks that write files.** Output such as a coverage report makes earlier results out of date. Add it to `ignore` or `.gitignore`. Keel prints the names of files a check changed.
- **Checks that start servers.** A check should stop what it starts. If something it left running still holds its output open, the check ends as `timeout`.
- **Not built yet.** Running checks in parallel.
