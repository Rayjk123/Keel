# Keel · Project context and future direction

**Keel is a configurable coding-agent harness and a laboratory for studying how much the harness changes a model’s performance.** The practical goal is a coding agent we trust enough to use on Keel itself. The research goal is a paper or engineering article that explains which interventions help, which hurt, for which models, and at what cost.

**Next milestone — project-defined verification as a bounded state machine.** Start with ordinary project commands, public feedback, repairs and an independent acceptance gate. Measure whether this reduces the need for a reviewer to intervene. Add browser agents and distributed execution after the underlying decisions are observable and reproducible.

## Where to resume

| Item             | Snapshot                                                                                                                                              |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Repository       | [Rayjk123/Keel](https://github.com/Rayjk123/Keel) · TypeScript · Node 22.18 or newer · MIT                                                            |
| Reference        | Locally recorded `origin/main` at `5d9c9a80`, including the harness lab and eval framework                                                            |
| Working branch   | `self-improvement-01` at `73134199`, one local implementation commit ahead of that reference. Check the remote before assuming merge status.          |
| Implementation   | Use Keel with proxied Sol for now. Keep provider selection in experiment configuration or adapters.                                                   |
| Review           | Codex owns independent tests, adversarial review, acceptance and intervention logging. The implementer cannot approve its own work.                   |
| Current boundary | Single-file implementation has worked under supervision. Autonomous repository-scale development and the proposed verification graph remain unproven. |
| First reading    | [Research log](RESEARCH.md) · [Ten-task study](eval/results/self01/README.md) · [Coding policies](CODING.md) · [Eval lab](eval/LAB.md)                |

This document prioritizes the latest design discussion over older to-do lists. The earlier idea of building specialized compiler feedback first is deferred. Try existing shell commands and project checks first. Keep automatic type retrieval or language-server integration as a separate, measurable hypothesis.

## What makes Keel useful

The key experiment is to hold the model, task, starting files, permissions and resource limits fixed while changing **one harness decision**. Then repeat across models. An extra confirmation turn can correct an error, spoil a correct answer or simply cost another request. Record all three possibilities.

- **Features are experimental variables.** Expose an explicit switch or policy. Preserve a simple baseline and record the resolved configuration. A profile is a convenient saved configuration, never evidence that those settings are optimal.
- **Control is a variable too.** Where supported, compare disabled, harness-controlled, model-controlled and hybrid behavior. A model may request a delegated capability. It cannot extend its own permissions or increase its budget.
- **Keep model-specific behavior out of core.** Put wire quirks and fixed correction hints in [protocol adapters](protocols/README.md). Bind an adapter explicitly. Do not infer a universal default from one model’s failures.
- **Keep the grade independent.** A fluent answer, successful tool call, passing public test and correct final workspace are different observations. Grade the requested outcome and retain failed attempts.
- **Optimize for learning and useful work.** External benchmark scores matter as validation. A higher aggregate score alone does not explain which component helped. Retain TypeScript while profiling concrete runtime bottlenecks before considering a rewrite.

## What exists today

| Area             | Current implementation and entry points                                                                                                                                                                                                                                             |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent loop       | [agent.ts](agent.ts) coordinates model turns, tool use and stopping. [messages.ts](messages.ts), [model.ts](model.ts), [text mode](text-mode.ts) and [native tools](features/native-tools.ts) separate message handling from provider formats.                                      |
| Tools and coding | [Tools](tools.ts) include shell, read, write, edit and patch. [Coding policies](CODING.md) cover instructions, plans, repository maps, search, working memory, Git, test feedback and self-review.                                                                                  |
| Configuration    | [JSON configuration](config.ts), [feature registry](features/registry.ts), [lifecycle](features/lifecycle.ts) and [model control](MODEL-CONTROL.md) define policies, resource attribution, discovery, activation and status. Support varies by feature.                             |
| Context          | [Window discovery](features/context-window.ts) and [context management](features/context-management.ts) handle estimates, reply space, trimming, summarization and overflow recovery. Working memory is a separate mechanism. Provider truncation can still invalidate assumptions. |
| Reliability      | [Session policies](reliability.ts) and [reliability guide](RELIABILITY.md) cover budgets, loop and progress detection, bounded recovery, verification, checkpoints and replay. Existing agent checkpoints do not imply graph resume support.                                        |
| Observability    | [Trace explorer](OBSERVABILITY.md) builds a local HTML snapshot with search, per-run inspection, feature costs and side-by-side comparison. Metrics and full capture differ in sensitivity. Scope large reports to selected runs.                                                   |
| Evaluation       | [Internal evals](eval/README.md) isolate specific behaviors. [Suite contracts](eval/SUITES.md) define fixtures, expected actions and graders. [Benchmark adapters](bench/) exercise external tasks and their official graders.                                                      |

### How verification works now

A normal agent with shell permission can run project commands. The restricted implementation experiments deliberately limited that access. Keel already has two useful mechanisms.

1. **Public feedback** uses `test_feedback` and a fixed `testCommand`. Harness mode runs checks at submission and can return failures for repair. Model mode exposes an on-demand tool. Hybrid supports both. Public checks consume resources.
2. **Independent completion verification** uses `completion_verification` and `verify`. Keel starts the executable with fixed arguments and passes JSON containing the answer, tool count and request count on standard input. A nonzero exit or execution error stops acceptance. Replay skips executing the verifier.

Here is an existing JSON configuration fragment for a trusted Keel checkout. Merge it into the chosen model configuration. The two commands illustrate the separation. A genuinely held-out grader must also be protected from inspection and modification.

```json
{
  "features": {
    "test_feedback": { "control": "harness", "maxRetries": 2 },
    "completion_verification": true
  },
  "testCommand": ["npm", "run", "typecheck"],
  "verify": ["npm", "test"]
}
```

Keel has no `npm run lint` script at this snapshot. A project with linting can add it to its own pipeline. Typechecking, linting, runtime tests and browser checks catch different defects. A Git worktree separates file changes but does not sandbox shell commands or protect secrets.

## Evidence so far

### Keel improving Keel

The [ten work orders](eval/results/self01/tasks.tsv) started from `5d9c9a80`. An initial [local pilot](eval/results/self01/attempts.csv) produced 35 invocations, including 11 guard stops. Four initial prompts confused the allowed candidate path with the repository path. After the model preference changed, all ten tasks restarted from the original source with proxied Sol. The protocols differed in access, prompting and feedback. A head-to-head ranking would be misleading.

The Sol experiment used Keel’s native loop with an experiment-specific read-only Codex CLI proxy requesting `gpt-6.2-sol`. Each request received one module and returned exact replacements. There were no shell tools, test execution or repository exploration inside the proposal. This was an experiment wrapper, not a general Sol CLI shipped by Keel.

**Seven of ten initial proposals survived review. All ten passed after three retries.** Codex wrote the acceptance checks, reviewed changes and handled integration. The ten checks failed on the unchanged baseline. The branch passed typechecking, 403 Node tests, 44 Python tests and 195 offline eval trials.

| Task                         | Outcome and lesson                                                                                                                            |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 01 · Proposal schemas        | Retry. Codex supplied the wrong interface. Internal tools have a direct name field before serialization.                                      |
| 02 · Ollama window selection | First pass. Prefer valid exact matches over inferred aliases.                                                                                 |
| 03 · Resource restore        | First pass. Validate counters before mutating any totals.                                                                                     |
| 04 · Streaming               | Retry. An implicit index could overflow after index 1023. Review added a regression case.                                                     |
| 05 · Capability status       | First pass. Expose active and inactive delegated capabilities.                                                                                |
| 06 · Review queue            | First pass. Reject malformed identities, rubrics and verdicts.                                                                                |
| 07 · Trial metrics           | Retry. Runtime checks passed while TypeScript caught an optional count.                                                                       |
| 08 · Workspace grading       | First pass. Report sorted per-file differences without contents. Codex updated expected diagnostics.                                          |
| 09 · Native tool IDs         | First pass. Reject duplicate IDs before side effects. Integration revealed a budget fixture using duplicate IDs. Codex separated those cases. |
| 10 · Experiment preflight    | First pass. Reject invalid bases and sparse levels while preserving explicit deletion.                                                        |

The [Sol ledger](eval/results/self01/sol.csv) and [raw edits](eval/results/self01/edits.json) preserve all 13 proposals. CLI totals were 295,716 input tokens including 33,536 cached, and 3,127 output tokens. The synthetic proxy response omitted usage. Keep CLI and harness accounting separate and report missing usage explicitly. The wrapper’s context overhead is itself worth measuring.

### Other evidence and open experiments

- [Completion policy](eval/results/completion-v1/README.md) — Qwen4 produced 32 correct drafts on four short tasks. No confirmation and format-preserving confirmation each kept 8/8 exact finals. Summary and self-review each kept 2/8. This is evidence of format damage on these tasks, not a general verdict on review.
- [Memory and tool recovery](eval/results/suites-v1/README.md) — fixing write recency improved scripted recall from 0/2 to 2/2. Live tasks still failed on sequencing. A later function-tag correction probe moved from 2/6 to 6/6 while doubling requests from 8 to 16. See the [research log](RESEARCH.md) for the narrow scope.
- [Sol reference](eval/results/sol-reference/README.md) — both routes passed four short questions. Keel’s initial edit failed at the proxy. A structured-action repeat passed on both routes. Treat transport failures separately. Direct Codex is a reference condition, and the independent grader decides correctness.
- [Trial 3](trial3/README.md) — fixed-harness local baseline. The checked-in partial report and later worktree queue log cover different snapshots. The queue paused below its 15 GiB disk floor with outcomes missing. Reconcile task IDs before publishing a denominator.
- **Trial 4** — paired context management on/off, pinned at `889511da`. The sibling runtime report showed 0/576 outcomes and a pause behind Trial 3 at inspection. No effect estimate is available. Check `Keel-trial3/traces/resume.log` and `Keel-trial4/traces/trial4/{STATUS.txt,report.md}` before resuming. Preserve pinned checkouts.

## Proposed verification graph

**Partly built.** [Verification graphs](VERIFICATION.md) implement P0.1 and P0.2 as JSON, with changed-path conditions from P1. Reviewer agents, parallel branches and the P0.3 study remain. The original proposal follows. The example uses YAML for readability. A versioned JSON representation would fit existing configuration and avoid requiring another parser. Choose one canonical schema before implementation.

The project supplies trusted states, commands, outcome routes and budgets. A small deterministic runtime advances the graph. Keel runs agent turns with constrained capabilities. The outer orchestrator assigns workers and owns integration. Keep the independent acceptance gate outside any path the implementation agent can bypass.

```yaml
version: 1
entry: typecheck
budget:
  max_transitions: 40
  max_repairs: 3
  timeout_seconds: 900
states:
  typecheck:
    type: command
    argv: [npm, run, typecheck]
    on: { pass: tests, fail: repair, error: escalate }
  tests:
    type: command
    argv: [npm, test]
    retry: { on: [transient_error], max_retries: 1 }
    on: { pass: ui_changed, fail: repair, error: escalate }
  ui_changed:
    type: condition
    changed_paths: ["viewer/**"]
    on: { matched: browser, unmatched: acceptance }
  browser:
    type: agent
    role: ui_reviewer
    evidence: [screenshots, interaction_log]
    on: { pass: acceptance, fail: repair, error: escalate }
  repair:
    type: implementation_agent
    feedback: public_failures
    on: { changed: typecheck, unchanged: escalate, exhausted: escalate }
  acceptance:
    type: independent_gate
    on: { pass: complete, fail: escalate, error: escalate }
  complete: { type: success }
  escalate: { type: failure }
```

The example spans multiple milestones. Begin with commands and a bounded repair edge. A project might prepend lint, insert integration tests or require human approval. A reviewer assigned to UI work should exercise named workflows against a running build, capture evidence, identify the failing interaction and distinguish unavailable infrastructure from a product defect.

### Semantics that matter

| Operation     | Required behavior                                                                                                                                                           |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Retry         | Repeat the same check against unchanged inputs. Count every attempt, preserve initial failures and label flaky recoveries. Retry only declared outcomes.                    |
| Repair        | Send bounded public diagnostics to the implementation agent. Record the resulting diff. A new revision invalidates earlier success unless reuse is explicitly proven safe.  |
| Revalidate    | Restart required checks for the changed workspace. Bind acceptance to the exact reviewed content, including uncommitted edits.                                              |
| Branch        | Choose a declared edge using recorded evidence. Missing evidence must never silently count as success.                                                                      |
| Fork and join | Later, run independent checks on consistent snapshots. Specify required branches, cancellation and how errors combine.                                                      |
| Escalate      | Stop with a reason, evidence and remaining budget. Keep private grader material out of repair prompts.                                                                      |
| Resume        | Later, restore the graph version, workspace identity, state, attempt counts, budgets and artifact references. Refuse incompatible resumes and avoid repeating side effects. |

Validate entry points, destinations, outcome coverage, reachable terminals and mandatory gates before execution. Permit intentional cycles with enforced global limits. Charge retries and repairs to the same parent wall-clock and resource budgets. Define timeout, cancellation, infrastructure failure and rejected changes separately. An exhausted run cannot become a success.

Record run and parent IDs, graph hash, node, attempt, revision, transition reason, result, elapsed time, tokens, tool usage and artifact references. Preserve evidence outside the writable candidate workspace. Pass concise failure summaries into the next model turn. Keep raw logs access-controlled and redact secrets.

## Development plan and exit criteria

| Priority | Deliverable                                                                                                                                | Evidence required to move on                                                                                                                               |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0.1     | Define a versioned graph contract, validator and deterministic transition function. Preserve existing `testCommand` and `verify` behavior. | Reject broken edges, bypasses and unbounded execution. Replay the same recorded results to the same terminal state.                                        |
| P0.2     | Execute fixed-argument commands, branch on results, distinguish retries from repairs, enforce budgets and emit trace events.               | Tests for pass, fail, timeout, cancellation, retry exhaustion, no-change repair and changed revision. Demonstrate that failed gates block completion.      |
| P0.3     | Connect public feedback and run Keel on its own tasks. Keep final grading independent.                                                     | Reproduce all ten original tasks from their baseline, then evaluate fresh held-out issues. Publish intervention counts and costs for both sets separately. |
| P1       | Add independent reviewer roles, changed-path conditions, resumable runs, baseline comparisons and bounded parallel branches.               | Verify stale evidence rejection, consistent joins, idempotent resume and reviewer isolation.                                                               |
| P2       | Add browser validation, graph visualization, multi-file implementation and orchestration across workers.                                   | Demonstrate a real workflow failure caught with evidence, then measure throughput, queueing, storage and isolation under concurrency.                      |

**First implementation slice.** Ask Sol through Keel for a pure transition function with no shell or model access. Codex should first define hidden tests for a pass path, a transient retry, a failed check followed by repair, a no-op repair and an exhausted cycle. Review the diff and independently reproduce every failure before connecting execution. Keep the graph opt-in during evaluation.

## Research plan

The central question is whether a model with structured verification and repair can outperform a stronger model with fewer interventions at comparable cost. A second question is whether the best policy depends on model, task class or context pressure.

| Condition | Intervention                                                |
| --------- | ----------------------------------------------------------- |
| V0        | No public verification. Independent grading still runs.     |
| V1        | Model chooses when to run available project checks.         |
| V2        | Harness requires deterministic checks and stops on failure. |
| V3        | Same checks with bounded feedback and repair.               |
| V4        | Independent agent review as a separate intervention.        |
| V5        | Deterministic checks, reviewer and bounded repair together. |

Start with V0–V3. Give conditions equivalent source access and isolate any differences in commands, repair budget and reviewer visibility. Use the same Sol transport for every condition. The original one-file, tool-free experiment cannot provide a fair shell-enabled control. Run a matched baseline again. Later compare local Ollama models or direct Codex with matched tasks and record any unavoidable differences in system prompts, tool access and accounting.

1. Freeze the revision, task list, graders, model identifier or digest, prompts, permissions, budgets and randomization before measuring. Use fresh workspaces and counterbalance order.
2. Keep tiny behavioral evaluations in CI. E0 tests termination and limits. E1 checks deterministic behavior and evidence. E2 probes individual capabilities. E3 checks edits and collateral files. Use held-out repository tasks for transfer, including TheseusBench if its task and grader contracts can be integrated.
3. Measure first-submission and final correctness, false acceptance and rejection, corrections and regressions, repair attempts, reviewer interventions, latency, tokens and cost per accepted task. Separate transient infrastructure loss from product failure. Report denominators and missing usage.
4. Label each intervention with actor, attempt, triggering evidence, cause, feedback, changed files and outcome. Distinguish setup errors, missing context, model errors, harness bugs, provider failures, flaky checks and grader defects.
5. Publish paired wins and losses by model and task alongside aggregate results. Repeated prompts are correlated. Report uncertainty across distinct tasks and separate exploratory retries from predeclared tests.

A useful article would follow one correct draft damaged by confirmation, one defect caught by verification and one false failure caused by the setup. Then show whether those mechanisms generalize across tasks. The [paper supplied as inspiration](https://arxiv.org/html/2612.02442v1) is a reading lead, not a source for the measurements here.

## Scaling and observability

Today the viewer reads local artifacts. For many parallel agents, give each run a separate workspace and output location. Let an orchestrator schedule work, enforce per-model concurrency and parent budgets, and reverify the integrated revision. Keep model routing, pricing and project policy outside the graph engine.

Preserve stable run, parent, span and event identifiers so future exporters can map to OpenTelemetry. Benchmark local writes before adding a collector. Measure overhead with tracing off, metrics and full payloads. If volume warrants it, add bounded queues, batching, explicit dropped-event counters and an optional local collector. A remote backend should remain optional. A future viewer should show state visits, repair diffs, retry counts, costs and a side-by-side comparison of two paths.

## Reproduce the offline checks

From a trusted checkout with dependencies installed, use a fresh output directory. The scripted suites require no live model. Some tests start loopback fixtures. CI definitions live in [ci.yml](.github/workflows/ci.yml).

```sh
set -e
npm run typecheck
npm test
python3 -B -m unittest discover -s bench -p 'test_*.py'
mkdir -p traces
out=$(mktemp -d traces/context-XXXXXX)
for tier in e0 e1 coding; do
  npm run "eval:$tier" -- --out "$out/$tier" --baseline "eval/baselines/$tier.json"
done
for suite in lab suite recall retry; do
  npm run eval:suite -- "eval/$suite.json" "$out/$suite"
done
npm run traces -- "$out"
```

Open `traces/index.html`. Keep the protocol, schedule, result rows, evidence and reports together. Do not refresh baselines just to clear failures. Live model calls, shell-enabled implementation, benchmark queues and publishing are separate deliberate actions.
