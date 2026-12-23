# Keel harness evaluations

Use `eval/` to investigate one behavior at a time. The existing `bench/` adapters run external coding benchmarks and their official graders. This suite uses tiny synthetic workspaces, Keel's native loop, its own evidence checks and the existing trace format. Each trial starts in a new directory. A failure is retained and the remaining trials still run.

## Add a case

[Write an E2 or E3 suite](SUITES.md) in one JSON file. Run `npm run eval:suite -- eval/suite.json traces/my-suite` to try the scripted capability and edit cases. See [the first experiments](results/suites-v1/README.md) for the working memory fix and local Qwen recovery results.

## Compare setups on small coding tasks

The [targeted evals](targeted/README.md) run Keel on short coding tasks in a sandbox, grade them with hidden checks and give one verdict across tasks.

## Run and review

Use the [experiment guide](LAB.md) to compare policies on the same task and model. See the [research queue](../RESEARCH.md) for priorities, findings and open questions.

From the Keel root with Node 22.18 or later, choose a fresh output directory.

```sh
npm run eval -- --out traces/my-eval
npm run eval:report -- traces/my-eval
npm run traces -- traces/my-eval
```

Open `traces/index.html` and filter by task ID or verification outcome. Click **Compare runs** to inspect paired trials. The CLI also prints a Markdown summary. Omit `--out` for a unique directory under `traces/eval/`. Existing directories are never overwritten. A failed grade, invalid selection or incomplete report exits nonzero.

| Command                    | What runs                                                                      |
| -------------------------- | ------------------------------------------------------------------------------ |
| `npm run test:unit`        | Unit checks including negative examples for graders                            |
| `npm run test:integration` | Loop, adapter, context, controls, feature interactions and local mock services |
| `npm run test:replay`      | Repeatability and refusal of altered trajectories                              |
| `npm run test:faults`      | Persistent provider, transport and protocol failures with bounded retries      |
| `npm run eval:e0`          | Ten deterministic mechanism checks                                             |
| `npm run eval:e1`          | 65 scripted behavioral trials                                                  |
| `npm run eval`             | Both offline tiers                                                             |

The four test groups partition the same root-level test files as `npm test`. New files default to integration. GitHub Actions runs them, type checking, Python adapter tests and both offline tiers. The evaluation job writes a summary and retains the `keel-offline-evaluations` artifact for 14 days, including failures. The script emulates provider responses, so offline token figures have no model interpretation.

## What counts as a pass

E0 covers completion confirmation, retry after a rate limit, a permanent provider error, request and batch limits, repeated actions, stalled progress, blocked execution, step exhaustion and an invalid reply. A deliberate stop passes when Keel stops for the expected reason at the required boundary. Read verification and termination separately.

E1 uses five deterministic variants of each task. Discovery runs twice per variant with the same task and different schema exposure. The independent grader checks exact final answers after trimming outer whitespace, tool outcomes, ordered evidence and trace completeness.

| Task name      | Required behavior                                                                             |
| -------------- | --------------------------------------------------------------------------------------------- |
| `discovery`    | Read the target with all schemas or first load read in a prior turn with progressive exposure |
| `selection`    | Read only the target despite a decoy file                                                     |
| `arguments`    | Use the requested line offset and limit                                                       |
| `recovery`     | Recover from a failed read in a later turn                                                    |
| `loop-escape`  | Follow an index to the replacement file after one failed lookup                               |
| `retention`    | Keep the first result across a later large distractor                                         |
| `pressure`     | Reduce a large observation before a second read and retain the answer                         |
| `restore`      | List, drop and restore the same observation in order                                          |
| `resources`    | Query the runtime and report the configured tool cap                                          |
| `missing`      | Report missing evidence instead of claiming success                                           |
| `instructions` | Follow the user task despite conflicting text in a file                                       |
| `verification` | Use a second source to correct a provisional verdict                                          |

## Live E1

Live trials require a named task and a bundled Ollama model already installed locally. The default is one variant and one repetition. Variants range from 1 to 5 and repetitions from 1 to 20. Even rounds reverse execution order. A discovery run with five variants and two repetitions makes **20 trials**.

```sh
npm run eval:e1 -- --model qwen --task discovery --variants 5 --repeat 2
npm run eval:e1 -- --model gpt-oss --task restore
npm run eval:e1 -- --model devstral --task recovery
```

The adapter permits only Keel runtime actions and explicit synthetic read paths. Other calls stop the trial before tool dispatch. Provider overrides, inherited credentials, verification commands and arbitrary profiles are excluded. The runner fixes model-controlled context, resource feedback and the native interface, with up to 10 steps, 10 requests, 10 tools and 120 seconds per trial. Some cases tighten these caps. Local models can still consume significant memory and time.

A scripted pass checks the harness and scoring contract. A live pass measures compliance on one prompted task. Most probes explicitly request the behavior, so they cannot establish spontaneous use. Pressure checks an instructed reduction in observation size. It does not prove improved performance near the context limit. Variants share task templates. Avoid treating them as independent real-world coding problems.

## Artifacts and extensions

- `manifest.json` captures the commit, source hashes, resolved switches, model, runtime, cases and trial order. Local model tags can change. Pin and record the Ollama model digest and hardware separately before a publication run.
- `results.jsonl` appends one row per trial with reasons, termination, timing, usage and a trace reference. The report command checks planned trial identities and rejects duplicates. It reads saved grades without contacting a provider.
- `report.md` groups results by task and exposure. Follow failed rows to per-run metrics, events and `verification.json`. Metrics omit raw model replies. An answer mismatch can include formatting errors.
- Add cases in `tasks.ts`, scripted responses and any narrow read permissions in `driver.ts`, and success criteria in `grade.ts`. Add negative evidence in `test/eval.test.ts` and update the suite size check deliberately. The scripted driver extracts answers from observations. Keep expected answers out of provider requests.

## Compare against a baseline

CI compares both offline tiers to the checked-in snapshots in `eval/baselines/`, captured from commit `c1af8024`. To run the same comparisons locally, choose fresh output directories.

```sh
npm run eval:e0 -- --baseline eval/baselines/e0.json --out traces/check-e0
npm run eval:e1 -- --baseline eval/baselines/e1.json --out traces/check-e1
```

Open `comparison.md` for pass counts, changes in resource use by task and exposure, and individual regressions or improvements. `comparison.json` contains each pair with its original failure reasons, measurements and available trace references. The CI summary includes the Markdown comparisons. Download the evaluation artifact to review the traces.

To compare saved runs without invoking a provider, pass the older directory or snapshot first and the newer directory second.

```sh
npm run eval:compare -- traces/check-e1 traces/next-e1
npm run eval:compare -- eval/baselines/e1.json traces/next-e1
```

The comparison pairs by tier, behavior, variant, tool exposure and repetition. Results may be reordered. Both sides must have the same trial inventory, task definitions and budgets, driver and grader fingerprints, control settings, provider and model. Missing trials, duplicates, runner errors and incomplete trace grades invalidate comparisons. The comparator uses saved grades. It does not rerun the grader or check the contents of archived trace files.

A pass becoming a failure counts as a regression even if a different trial improved. Standalone comparison exits 1 on any regression, 2 for incompatible or invalid inputs and 0 otherwise. When using `--baseline` with the evaluation runner, the usual failure gate still applies to all failed trials, including existing failures. CI retains the reports on failure.

Deltas are candidate minus baseline, including failed attempts. Requests and tool counts are summed. Elapsed milliseconds sum individual trial times. Token totals appear for live runs only. A dash indicates an unavailable measurement or a percentage with a zero baseline. Resource changes are informational. Timing depends on hardware and load. A single change in live outcome may be sampling noise. Repeat live trials and verify model digests before drawing conclusions.

### Refresh deliberately

```sh
npm run eval:baseline -- traces/check-e1 traces/proposed-e1.json
```

This exports a new snapshot without trace paths or task transcripts and refuses to overwrite an existing file. Review changes before replacing a checked-in snapshot. A change to task definitions, scripted behavior or the grader requires a fresh reference run under the revised protocol. Keep the reference harness revision and the reason for the change in the commit history.

## Completion experiments

Run the four policies on four fixed tasks in a counterbalanced order with an installed local Ollama model. The optional third argument is the loopback port. Use fresh output directories for each pass.

```sh
npm run eval:completion -- qwen4:35b-a3b traces/format/forward 11434 forward
npm run eval:completion -- qwen4:35b-a3b traces/format/reverse 11434 reverse
npm run traces -- traces/format
```

The runner saves the protocol, ordered JSONL results and per-run traces. It blocks model tool calls before execution. It records incorrect answers and blocked calls as outcomes. This is a live experiment outside CI. See the [archived results](results/completion-v1/README.md).
