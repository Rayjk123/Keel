# Keel self-development round 1

Sol supplied all ten integrated implementation changes through Keel. Codex wrote the tests, reviewed every diff, returned three tasks for repair and applied the reviewed edits with mechanical formatting. No local-model code was imported. The ten independent checks failed on the original tree and passed after integration.

## Sol results

| Task | Outcome | Intervention |
| --- | --- | --- |
| 01 Proposal schemas | Retry | Codex incorrectly specified the serialized function.name shape. The mock provider and compiler caught it. ToolDef has a direct name field. |
| 02 Ollama window selection | First pass | None |
| 03 Atomic resource restore | First pass | None |
| 04 Stream indices | Retry | Review found an implicit overflow after index 1023. Codex added a failing case and corrected the test's message type annotation. Sol validated resolved indices. |
| 05 Capability status | First pass | None |
| 06 Review queue identities | First pass | None |
| 07 Trial metrics | Retry | Behavior passed but TypeScript detected a possibly absent missing count. Codex supplied the optional field contract. |
| 08 Workspace diagnostics | First pass | Codex updated the previous exact-output assertions to include the new path details. |
| 09 Duplicate tool IDs | First pass | The first integration run passed 401/402 tests. A budget fixture reused one ID twice. Codex gave it distinct IDs and kept the duplicate batch as a separate no-side-effects test. |
| 10 Experiment preflight | First pass | None |

**Verification** under Node 22.18.0 passed typecheck, 403 Node tests, 44 Python tests and 195 scripted trials. E0, E1 and coding matched all 123 baselines. Lab, suite, recall and retry passed 64, 4, 2 and 2 respectively. The viewer indexed all 195 traces.

## Sol protocol

At the operator's model switch, restart each [work order](tasks.tsv) from commit 5d9c9a80. Each attempt uses Keel execute with the native adapter, streaming and reasoning replay off, no tools, one request, no confirmation. An experiment-only wrapper adapts eval/reference.ts to pass the source and order through Codex CLI 0.171.0 requesting gpt-6.2-sol in ephemeral read-only mode. The proxy rejects tool use. Each response specifies ordered exact replacements. Each old string must occur exactly once at application time. Tests and other source files stay outside the prompt. This measures supervised single-file editing. Repository navigation, test execution by the model and autonomous repair remain untested.

[Sol ledger](sol.csv) records first proposals (s), fresh retries (t), extra instructions, final test and compiler outcomes, and SHA-256 hashes before formatting. [Raw replacements](edits.json) reproduce the proposals against the baseline. Seven of ten first proposals survived review. All thirteen sessions ended normally. CLI totals include 295,716 input tokens (33,536 cached) and 3,127 output tokens. The wrapper carries substantial context overhead. The synthetic response omits usage so Keel's native token counters alone would undercount this route.

## Local pilot before the switch

The [local ledger](attempts.csv) covers 35 invocations including 11 guard stops and two failed public checks. No first attempt cleared review. Four were confounded by path instructions. Later attempts include partial snippets and unfinished review. The two protocols differ in tool access, feedback and setup, so these counts cannot establish a model ranking.

The experiment driver was adapted from the original scripts/propose.ts. The initial runs seeded a fresh candidate.ts with the real source, or a prior candidate on a targeted repair. Keel allowed read, write and edit on that one file. Its public check rejected an empty or unchanged file and ran Node syntax checking without executing the candidate. Each invocation had at most ten requests, ten tools including public checks, and seven minutes. A model could retry within that invocation. New invocations count as interventions. The baseline runner remained fixed throughout the experiment.

The acceptance checks in test/self.test.ts all failed on the original code. They were written independently during generation, never provided to the model, and then run alongside strict typechecking on reviewed edits. A successful termination alone earns no credit. Full integration also requires the repository test and eval suites. This sample is deliberately restricted to single-file work, with some detailed implementation constraints. It does not measure autonomous repository navigation or compare models on equal tasks.

### Local interventions

- Setup. The built-in proposal command starts with a blank file. Codex added seeding and a no-change check in a private experiment driver. Codex corrected the initial typecheck fixture to include JavaScript imports before grading.
- 01, 02, 04, 05. The first prompt named both the original path and candidate.ts. All four stopped at the guard before dispatch. The first driver did not log rejected arguments, so the exact requests are unknown. Codex removed the original path and added blocked name/path diagnostics. The second group started with this revised prompt.
- 01b. A speculative serializer signature failed typechecking and a later bash call hit the guard. Codex supplied the actual interface and requested a second model.
- 02b. The proposed alias logic stripped tags, mishandled null records and could miss a valid later record. Codex supplied the edge cases.
- 03 and 03b. The first solution and the first feedback attempt accepted unsafe integers. Codex pointed to the specific safe-integer predicate and seeded the previous candidate.
- 04b. Only reasoning indices were checked. Codex requested the missing tool-call guard and clarified explicit null handling.
- 05b. Runtime checks passed but TypeScript rejected assignment of a new field to an inferred object. Codex suggested returning a fresh object.
- 02c. A valid name was skipped if the other alias field was null. Codex added this case and asked for a targeted fix.
- 04c. Both loops were guarded but the tool loop treated explicit null as omission. Codex added this assertion and explained the fallback behavior.
- 06. The candidate dereferenced null items before validation, missed blank labels, then attempted bash. Codex explained validation order and requested an edit without shell access.
- 07. TypeScript rejected an optional counter comparison. Unsafe integers and blank failure labels also survived validation. Codex returned those diagnostics.
- 04d. The explicit-null repair passed. The new tests also cover both ends of the supported range and out-of-order valid chunks.
- 05c. The candidate made the correct edit and then attempted an unauthorized shell call. The guard prevented execution. Codex salvaged the already written file after diff inspection and independent verification. This counts as a failed session with an accepted patch.
- 08. The first patch detected a mismatch but still did not say which files differed. A subsequent shell request was blocked. Codex clarified the diagnostic contract, including filenames that shadow object properties.
- 09. The model never wrote a file despite internal no-change feedback. Codex specified where the adapter assigns IDs and asked for two edits.
- 10. A first implementation used Array.some, which skips holes. It also bypassed the existing field-deletion helper for null levels. Codex added an explicit test for deleting a configured value and requested a narrow retry from the original source.
- 01c and 01d. Devstral tried to serialize a parsed response instead of filtering outgoing schemas. Typecheck and the mocked provider test rejected it. A scoped blank-file attempt then exhausted the public feedback budget without writing. Codex changed the handoff to a tool-free Keel turn that returned two statements for insertion. Codex placed them after the existing incoming guard. This was a supervised patch, not an independent file edit.
- 06b and 06c. Retrying from the full module still dereferenced null items, and a scoped write attempt hit the guard. Codex switched to a tool-free function proposal.
- 07b. The initial metric tests missed an invalid fractional missing-usage count below the request total. Codex added that case, negatives, missing counts and non-string labels. The revised tests rejected a patch that dropped count validation while resolving a compiler error. Codex requested a standalone function based on the earlier stricter version.
- 08b. The replacement diagnostics passed exact-output and confidentiality checks. Codex updated the old test to assert the preserved first marker and added exact per-file checks in the new suite.

- 06d omitted the empty queue check. 06e applied item rules to verdicts. 07c carried forward an incomplete count check in the supplied context. 09b hit the guard and used a different error message. The final local candidates 07d, 09c and 10b were set aside at the switch without acceptance.
- Later tool-free runs returned snippets for manual placement. The first five full-file runs and their retries should be distinguished from these assisted attempts.

### Local ledger conventions

In [attempts.csv](attempts.csv), a number without a suffix is the first attempt. Later letters mark supervised retries. The terminal column is Keel's own stop reason. A model_finished row can fail independent checks. The tools column marks a failed tool with an exclamation point. A guard rejection happens before dispatch. Times include model startup, other local work and overlapping calls. Token totals are reported counts including cached input. Do not interpret this run as a latency comparison. Source hashes refer to baseline file bytes. Candidate hashes refer to generated bytes before formatting. All changes must pass the external suite before acceptance.
