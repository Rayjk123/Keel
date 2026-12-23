# Let Keel work through a list

`npm run improve` takes the next task from [tasks.json](tasks.json), does it in a separate copy of the project, and checks it. If every check passes, you get a branch and a report. Merging is always up to you.

You need macOS, Node 22.18 or later, and a signed-in Claude Code (`claude auth login`). From the Keel folder:

```sh
npm install
npm run improve
```

The first time, it shows you the model and the checks, and asks before it starts. It asks again whenever they change.

| Command                              | What it does                                                          |
| ------------------------------------ | --------------------------------------------------------------------- |
| `npm run improve`                    | Do the next task                                                      |
| `npm run improve -- run --count 3`   | Do up to three, one after another                                     |
| `npm run improve -- run ID`          | Do this task, also if it was tried before                             |
| `npm run improve -- list`            | Show every task, and how many changes you accepted                    |
| `npm run improve -- show ID`         | Show what changed and what checked it. `--diff` adds the whole change |
| `npm run improve -- accept ID`       | Record that you want it, and print the merge command                  |
| `npm run improve -- reject ID "why"` | Record that you don't. The next try at this task is told why          |

It starts from the commit you are on. Use `--from origin/main` for another one.

## What happens to a task

1. Keel copies the commit into a temporary folder, with its history but no other branches. Your open files are not touched.
2. The model makes the change. The checks in [checks.json](checks.json) run each time it says it is done: types, tests, then a second model that tries to break the change. A failure goes back to be repaired, up to four times.
3. Keel commits the result, makes sure it holds exactly the files that passed, and runs the types and tests once more on a fresh copy.
4. If they pass, the commit becomes the branch `keel/ID` in your repository. If anything fails there is no branch, but the report and the unfinished change are kept.

A task that failed is not tried again by itself. If Keel could not work at all, for example at a usage limit, it stops and the task stays on the list.

## What it can and can't do

- **It never merges or pushes.** `accept` only records your decision, which is how the share of accepted changes is counted.
- **Its commands run in Keel's [sandbox](../DAILY.md#permissions).** They can't write outside the copy, read your home folder or other projects there, or use the network. What they start is stopped at the end, except a program that puts itself in a session of its own. It stays inside the sandbox and can't change the branch. Nobody is there to say yes, so anything that needs a yes is refused.
- **It can't change which checks run.** They are read before it starts, from your folder. It can edit what they call, such as a test or a script in `package.json`. The reviewer is told to look for that, and the report lists those files first.
- **A pass is not a promise.** The reviewer misses some bugs and sometimes rejects good work. Tests that need the sandbox themselves are skipped inside it, so run `npm test` yourself before you merge a change to permissions.
- **It uses your Claude plan**, for the author and for each review. The report says how much.

Reports, traces and logs are in `~/.keel/projects/<name>-<id>/improve/`. To replay a run step by step:

```sh
npm run graph:view -- --traces ~/.keel/projects/<name>-<id>/improve/ID-1/traces
```

## Use it in another project

Make an `improve` folder with these files:

- `tasks.json`: `version`, `tasks` with an `id`, a one-line `title` and the full `task`, and `copy` for folders that Git ignores but the checks need, such as `node_modules`.
- `profile.json`: a [Keel profile](../RELIABILITY.md) that names the checks in `verificationGraph`.
- The checks: a [verification graph](../VERIFICATION.md).

Then, in that project:

```sh
npm --prefix ~/path/to/Keel run improve
```

Write a task the way you would for someone new: what is wrong now, what should happen, and what must stay the same.

`npm run eval:self` can [grade this worker](../eval/changes/README.md#can-keel-improve-keel) on tasks with hidden checks.

## Hand out tasks another way

[loop.ts](loop.ts) is a script on top of Keel. It owns the list, the branches and your decisions, and Keel knows nothing about them. [scripts/work.ts](../scripts/work.ts) does one task in the folder it is started in, and is all another program needs:

```sh
echo '{"task": "..."}' | node ~/path/to/Keel/scripts/work.ts PROFILE.json RESULT.json
```

It exits with 0 when every check passed, 1 when the work is not good enough, and 75 when it could not work and should be tried later. Start it in a copy, because it changes the files there.
