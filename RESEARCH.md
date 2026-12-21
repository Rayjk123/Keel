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
