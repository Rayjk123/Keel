# Reviewer evals

Twenty real changes to Keel, each in a good and a bad version. A reviewer sees one version at a time and says whether to accept it. The score is how many bad ones it catches and how many good ones it wrongly rejects.

```sh
npm run eval:reviewer -- traces/my-reviewer --rounds 3 -- node my-reviewer.ts
```

Everything after the second `--` is the reviewer's own command. Give paths to it in full, because it runs inside the project under review.

## What the reviewer gets

It starts in a fresh copy of Keel, as it was before the change, with the change applied but not committed. `git diff` shows it. The input is the same JSON a [verification graph](../../VERIFICATION.md) command gets, with what was asked in `task` and the changed files in `changed`.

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

It caught 60 of 60 bad changes and rejected none of 60 good ones. So these cases show when a reviewer is broken, but can't show that one is better than a single read.

## The cases

The bugs come from reviews of Keel, from its first self-improvement round, or were written for the case. Each `case.json` says which. An early trial of the Sonnet reviewer also found real faults in five good versions or their requests, which were then corrected.

Cases with the split `held` are for confirming a reviewer once it is finished. Pass `--split held` to use them.

A reviewer that can read outside its folder could find the answers in this one. Keep it inside the project it was given.

## Add a case

Make a folder in `cases/`:

| Path | Contents |
|---|---|
| `case.json` | The commit to start from, the split, the request, the bug, where it came from, the files that change and the existing tests to run |
| `good.patch` | The change done right |
| `bad.patch` | The same change with the bug, in the same files |
| `check.mjs` | The proof. It gets a token and must print `checks passed TOKEN` as its last line |

Then run `npm run eval:cases -- NAME`. It needs Docker, and confirms that the check fails before the change, passes on the good version and fails on the bad one. The project's own tests must pass on both, since a reviewer is for what tests miss.
