# Keel harness research

## Direction

Use the same task and model under different harness policies. Measure outcomes, intervention harm, token use and latency separately. Keep model outputs, grades and held-out verification independent. Use Keel for isolated implementation with an external acceptance gate. Never use a model's success claim as a grade.

## Original priorities on harness-lab (base 889511da)

Items 1–5 complete locally. Item 6 is next.

1. P0. Preserve existing defaults, replay and experiment baselines. Fix replay timing drift and validate the Devstral-written interaction function before accepting it.
2. P0. Integrate the unified registry, lifecycle hooks, feature decisions and resource attribution. Checkpoint and replay must preserve policies and budgets.
3. P0. Verify bounded retry, replan and rollback, context strategies, session memory alternatives and model activation. Refuse escalation of disabled features.
4. P0. Build JSON sweeps and interaction reports, with deterministic behavior evaluations, negative cases, CI and same-model Codex reference comparison.
5. P0. Adversarial review after implementation. Reproduce defects, add failing regressions, fix and repeat all layers. Record evidence and limits below.
6. Follow-up. Expand held-out coding tasks and paired live model tests after verifying mechanics. No default recommendations from scripted grades.

## Running experiments

Leave the pinned sibling checkouts Keel-trial3 and Keel-trial4 untouched. They run local Docker and Ollama trials. Status lives at their respective traces/resume.log and traces/trial4/STATUS.txt. Avoid periodic Codex polling. Keep live experiments out of CI.

## Implementation record

Keel ran on local Devstral 24B in an isolated scratch folder with only read/write on candidate.ts permitted. The first interaction function rejected finite cells. The second attempt described a solution without creating a file. A public existence check on the third run produced a file with literal backslash-n sequences, showing why a stronger independent check is needed. Local scratch evidence lives under traces/dogfood. These calls shared Ollama with a Trial 3 Devstral job, so elapsed times may be affected.

## Decisions and verification queue

- Implemented on harness-lab. The feature registry and frozen lifecycle events feed decision traces, direct resource totals and viewer comparisons. Recovery, context strategies, bounded memory and allowlisted native activation are opt-in. The JSON factorial runner produces trial rows and pairwise interactions. See eval/lab.json for the CI design.
- Dogfooding threshold met for isolated candidate modules. After correcting escaped newlines and checking the arithmetic independently, kept the interaction helper. Keel wrote eval/transitions.ts in one attempt under scripts/propose.ts with a syntax gate. Require independent behavioral tests and human or Codex review before integration. Keep grader, permission boundary, rollback and merge authority outside the candidate process.
- Initial verification. 64 scripted cases passed. Recording elapsed milliseconds during replay broke deterministic comparisons. Replay now uses zero for timing. Wrong answers with missing or out-of-order evidence must fail even when the final text matches.
- Sol comparison. Both routes passed all four short questions. Direct Codex passed the single-file edit. Keel stopped with proxy_format after reading the file. The original adapter did not capture the rejected payload, so its exact cause is unknown. Keep the failure alongside a structured-action replication.
- P0 complete. The structured-action replication passed on both routes. See [results](eval/results/sol-reference/README.md).
- P1 next. Broaden the held-out edit set, counterbalance order across repeated runs, and compare one feature at a time on the same model before recommending defaults. Monitor free disk before additional Docker jobs. The local queue has a 15 GiB floor.

## Adversarial checks and fixes

- Checkpoint resume lost feature totals even when usage survived. New snapshots retain them and reject malformed counters. Replay rejects changed context strategies. Replay timing is deterministic.
- A stale rollback target could survive a later shell or failed mutation. Invalidate it before the attempt. Refuse to undo concurrent edits. Test rollback on dirty files and replay without workspace writes.
- Check activation before use and test same-turn attempts, deactivation, unauthorized features and progressive discovery. Exercise budget exhaustion and observer failures.
- Require tool results in the right order. Reject failed calls, false key matches, partial values and missing activation or recovery decisions. Grade drafts only when an additional confirmation or review request ran. Mark missing usage as partial.
- The Sol transport now decodes structured edit actions with negative tests for malformed responses, unexpected paths and unsupported tools. Keep the original failure as evidence.

## Verification and restart

Node 22.18 typecheck and all 383 tests passed, including separate CI layers (146 unit, 222 integration, 6 replay, 9 faults). All 43 Python benchmark tests passed. E0 10/10, E1 65/65 and coding 48/48 matched the baselines with zero regressions. The 64-case scripted sweep passed. Chromium opened the Features table and comparison panel of the 187-run local report at traces/lab-release/index.html without page errors.

Run npm run typecheck and npm test, then follow [the lab guide](eval/LAB.md) for fresh outputs. CI includes the scripted sweep. Live model calls remain manual. The next useful handoff is a bounded Keel-written module with external tests, followed by a review of the diff. Expand to multi-file tasks after observing repeated independent passes. Keep the existing benchmark checkouts pinned.

## Eval framework work queue

- P0. Extend the lab runner so one versioned JSON file defines fixtures, prompts, resource limits and independent graders. Include both E2 capability probes and E3 edits. Keep E0 and E1 intact.
- P0. Reproduce a failure before changing the harness. Compare the same conditions after the fix and keep the case in CI. Validate on a local model separately.
- P1. Preserve trial-level evidence, detect incompatible comparisons, report regressions and support independent review. Keep scripted and model evidence separate.
- P2. Add more held-out tasks, calibrate subjective graders and connect external suites. Keep the paused Trial 3 and 4 worktrees pinned.

### Eval framework checkpoint

- P0 complete. [One-file suites](eval/SUITES.md) use the existing runner for scripted CI and live Ollama. E2 probes and E3 exact edits have bounded workspaces, resource limits, trace-linked evidence and independent graders. The scripted path joins CI.
- P0 complete. [Recorded experiments](eval/results/suites-v1/README.md) include failures and successful interventions. Recall now breaks ties by latest write. The opt-in invalid_tool_call retry requests a fresh native call for a missing opening wrapper. Printed calls are never executed. Generic retries failed replication. No defaults changed.
- P1 complete. Matched conditions, cross-run checks, failure breakdowns and advisory human or local model review are available. Keep the deterministic grade independent. Fixed a flaky proxy test by checking flush order directly.
- Verification on Node 22.18. Typecheck, 390 Node tests, 43 Python tests, 123 baseline trials with zero regressions, 64 factorial trials and 8 new scripted cases passed. Local viewer at traces/suite-verified/index.html.
- P1 next. Investigate batched actions when separate turns are requested and confirmation drift after correct edits. Evaluate negative examples where XML is wanted. Replicate across models and fresh tasks before changing defaults. Free disk remains a constraint for the paused external trials.

## Protocol separation and self-development

- Model names never select a correction. The [protocol registry](protocols/README.md) owns recognition and fixed hints. Keel controls budgets, native execution and replay. An invalid_tool_call policy now needs an explicit protocol. Existing model defaults are unchanged.
- Keel was used to develop the detector. Qwen3-Coder failed to stream a full adapter containing literal markers. Devstral submitted text without a file and failed the public gate. Qwen then produced the narrower detector using escaped delimiters in two steps. The request specified the matching conditions. Independent tests and manual review controlled integration. The result demonstrates bounded implementation with supervision.
- The adapter recheck repeated the three previous Qwen read prompts twice each. Without correction 2/6 passed in 8 requests. With function-tags 6/6 passed in 16 requests. These are regression probes on one model. Local evidence lives in traces/protocol-live. Typecheck, 392 Node tests, 44 Python tests and 195 offline trials passed.
- P1 next. Measure first-attempt and repaired success on fresh single-file issues with held-out acceptance tests, including code containing protocol syntax. Track empty submissions and transport errors separately.
- P2. Add isolated multi-file proposals with an explicit path allowlist, diff review and independent checks. Keep grading, permission changes and merging outside the proposing agent.

## Self-development round 1

Run from main 5d9c9a80. See [ten work orders](eval/results/self01/tasks.tsv). Use proxied Sol through Keel for implementation until directed otherwise. Keep model selection outside core. Codex owns the experiment runner, held-out tests, review, rejection feedback, formatting and integration. A first attempt means one Keel invocation including its own internal feedback turns. A new invocation with feedback counts as an intervention even when the defect was in the experiment setup.

1. P0. Record each attempt, including failures before an edit, blocked requests and repairs. Isolate one real module per task. No model access to grading or integration.
2. P0. Require a manually reviewed diff, independent negative and positive tests, typecheck and the full regression suite. Compare the ten new tests to the unchanged baseline.
3. P1. Separate experiment setup friction from model errors. Use repeated failure patterns to prioritize the next changes. Do not extrapolate single-file results to general issue completion.

Round 1 completed locally. [Results and interventions](eval/results/self01/README.md) cover the interrupted local pilot and ten Sol patches. Seven Sol first attempts survived review. Three needed feedback. All ten passed integration.

Next priorities

1. P0. Supply relevant TypeScript signatures automatically, then evaluate isolated compiler feedback against the same tasks. Two Sol retries involved types outside the visible source file.
2. P0. Preserve separate CLI and Keel usage accounting for proxy runs. Keep guard stops distinct from patch quality.
3. P1. Test a seeded proposal workspace with one visible path and a no-change check. Hold the transport and file access constant before comparing models.

## 34-task harness comparison

Three local models (Qwen3-Coder 30B, GPT-OSS 20B, Devstral 24B) ran 34 compare-split tasks under four setups: bare (native bash, no Keel), no-checks (Keel in observe mode), checks-only (visible checks stop the run on failure), and checks-and-repair (up to three repair loops). 952 runs total; Qwen and GPT-OSS ran 3 reps each, Devstral ran 1.

Keel in observe mode made no detectable difference for Qwen (−1 pp, p=1.000) but significantly helped GPT-OSS (+18 pp, p=0.008). Both capable models were substantially hurt by check-stop mode (Qwen −59 pp; GPT-OSS −61 pp; both p<0.001 after Holm correction), mainly because visible checks rejected 75–89% of correct answers on the new 26 tasks. Checks-and-repair recovered only 7 pp (Qwen) and 4 pp (GPT-OSS) over checks-only while multiplying token use 3–9×. Devstral rarely passed any task regardless of setup and returned incomplete verdicts (1 rep only). Visible checks did reliably cut false finishes across all models, but at a heavy pass-rate cost for the two capable models.

[Full results and exploratory check-accuracy analysis](eval/results/compare36/README.md).
