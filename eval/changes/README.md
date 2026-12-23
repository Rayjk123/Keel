# Reviewer evals

Twenty-eight changes to Keel, each in a good and a bad version. A reviewer sees one version at a time and says whether to accept it. The score is how many bad ones it catches and how many good ones it wrongly rejects.

```sh
npm run eval:reviewer -- traces/my-reviewer --rounds 3 -- node my-reviewer.ts
```

Everything after the second `--` is the reviewer's own command. Give paths to it in full, because it runs inside the project under review.

## What the reviewer gets

It starts in a fresh copy of Keel, as it was before the change, with the change applied but not committed. `git diff` shows it. The input is the same JSON a [verification graph](../../VERIFICATION.md) command gets, with what was asked in `task` and the files this version changed in `changed`.

It prints one JSON object, as a graph command with `"result": "json"` does:

```json
{ "outcome": "fail", "feedback": "A count of 0 is treated as missing." }
```

The outcome is `pass` or `fail`. Anything else, a crash or a timeout is a broken review. It is never counted as a verdict, and `--resume` tries it again.

## Read the result

`report.md` leads with whether the reviewer can tell good changes from bad. Rejecting everything catches every bad change and still scores nothing, because the good versions count against it. Each case counts once, however many rounds it had.

Add `--against OLDER_OUTPUT` to ask whether one reviewer beats another on the same cases.

Read the feedback too. A reviewer can reject a bad change for the wrong reason, and only a person can see that.

`one-look.ts` is the simplest reviewer to beat. Sonnet reads the change once on your Claude subscription and runs nothing.

```sh
npm run eval:reviewer -- traces/one-look -- node $PWD/eval/changes/one-look.ts
```

On the first twenty cases it caught 60 of 60 bad changes and rejected none of 60 good ones, so those show when a reviewer is broken. On the eight harder cases below it caught 9 of 24 and rejected none of 24, so those leave room for a better reviewer. `shorter-output`, `review-queue` and `trial-metrics` were corrected after those counts, so measure both reviewers again before comparing them.

The reviewer built into verification graphs takes its settings as JSON:

```sh
npm run eval:reviewer -- traces/graph-reviewer -- node $PWD/scripts/review.ts '{"model":"claude-sonnet-5-6","connection":"claude-code","effort":"medium"}'
```

One round with Sonnet at medium effort caught 13 of 13 bad changes and rejected 2 of 13 good ones. That covers the eight harder cases and the five older held ones. One rejection was a real side effect of the good `shorter-output`, which can cut off the reason a check broke. The other read "visible text" in `review-queue` more strictly than the case does. One round is too few to say how often it rejects good work.

## Can Keel improve Keel?

`eval:self` gives the same requests to a worker, such as Keel with Sonnet, and grades the change it makes.

```sh
npm run eval:self -- traces/my-worker --workers 2 -- node $PWD/eval/changes/one-try.ts --model claude-sonnet-5-6
```

The worker starts in a fresh copy of Keel as it was before the change. It gets `{"task": "..."}` as JSON input, and leaves its changes in the folder. Exit code 0 means it says the work is finished. Exit code 75 means it could not work, for example at a usage limit. That try is not graded, and `--resume` repeats it.

A change is right when the hidden check and the project's own tests both pass. The worker never sees the check or the known good change, and the tests are put back to the good change's versions first, so weakening one does not help. `report.md` counts right changes, and changes handed over as finished that were wrong. Files changed beyond the known good change are listed for you to read.

Use `--against OLDER_OUTPUT` to compare two workers or two versions of Keel. `--split held` confirms the winner.

`one-try.ts` is the simplest worker to beat: the `keel` command gets the request once.

With Sonnet it got 6 of 6 tasks right in one try each. So with a strong model these tasks show when a change makes Keel worse, and there is little room to show that it got better.

The worker behind [`npm run improve`](../../improve/README.md) takes the same input, so it can be graded too. It repairs its work until Keel's checks and the reviewer accept it:

```sh
npm run eval:self -- traces/improve-worker --seconds 7200 -- node $PWD/scripts/work.ts $PWD/improve/profile.json
```

## The cases

The bugs come from reviews of Keel, from its first self-improvement round, or were written for the case. Each `case.json` says which. An early trial of the Sonnet reviewer also found real faults in five good versions or their requests, which were then corrected.

Eight cases were written because one read is likely to miss them: `count-retries`, `english-git`, `log-files`, `longer-trace`, `shorter-marker`, `shorter-output`, `step-limit-message` and `too-many-calls`. Each change looks right on its own, and the bug only shows in a file outside it. They measure whether a reviewer looks around the project, not how often such bugs happen.

Cases with the split `held` are for confirming a reviewer once it is finished. Pass `--split held` to use them.

A reviewer or worker that can read outside its folder could find the answers in this one. Keep it inside the project it was given.

## Add a case

Make a folder in `cases/`:

| Path         | Contents                                                                                                                           |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `case.json`  | The commit to start from, the split, the request, the bug, where it came from, the files that change and the existing tests to run |
| `good.patch` | The change done right                                                                                                              |
| `bad.patch`  | The same change with the bug                                                                                                       |
| `check.mjs`  | The proof. It gets a token and must print `checks passed TOKEN` as its last line                                                   |

Then run `npm run eval:cases -- NAME`. It needs Docker, and confirms that the check fails before the change, passes on the good version and fails on the bad one. The project's own tests must pass on both, since a reviewer is for what tests miss.
