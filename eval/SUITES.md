# Adding a Keel eval

Start with [suite.json](suite.json). It runs an E2 capability probe and an E3 single-file repair. The same runner supports scripted providers and local Ollama models. Keep synthetic fixtures small and public. The suite writes raw answers, tool arguments, observations and final files to disk even with metrics-only tracing.

```sh
npm run eval:suite -- eval/suite.json traces/before
npm run eval:suite -- eval/suite.json traces/after --baseline traces/before
npm run eval:suite -- eval/suite.json traces/live --live --model qwen3-coder:30b --repeat 2
npm run traces -- traces/after
```

Use a fresh output path each time. Scripted trials run in CI. A live experiment needs an installed local tag and explicit consent via the live flag. No downloads, credentials, shell or candidate execution are needed.

## Case contract

A file has version 1, a lowercase name and a cases array. Each case needs a unique lowercase id, tier, prompt, files, limits and expect. An empty files object is allowed. These are synthetic workspaces with up to 16 flat filenames and 65,536 characters per file. Each trial starts fresh.

- E2 permits reads of fixture files, Keel actions, planning and working memory as enabled. E3 adds native edits to existing files listed in expect.files. The grader compares the entire resulting workspace, including unchanged files. It never executes the edited code.
- Limits are positive integers for requests (up to 24), tools (20) and milliseconds (300000). Requests also bound the step count. Provider generation is capped at 768 tokens per call.
- expect.answer compares trimmed text. expect.calls lists the complete sequence of operations, one per turn. The grader checks the tool, specified argument fields, success by default, optional error and optional contains against the visible result. Use an empty array for a no-tool case. Optional expect.context checks a substring of workspace context injected before the first answer. Optional expect.decision requires a feature and reason from the trace.
- script supplies one provider reply per turn. A string is a text answer. An object names a tool and its arguments. The last string repeats if Keel asks for confirmation. Live models never receive the script or grading key. A scripted pass validates integration and grading, not model skill.
- Optional base and sweep follow [the experiment guide](LAB.md). The default compares none and preserve_format. Use an empty sweep object for just the base. A fixed seed determines condition order. Repeated identical prompts at temperature zero can be highly correlated.

## Read the evidence

Open report.md for condition totals and failed checks. Each numbered folder has evidence.json and a trace. Pairs compare against the first condition in the same task, model and round. Baseline comparisons instead match identical levels between runs. Protocol fingerprints include the input, schedule settings, model digest and evaluator sources. Keep results.jsonl with protocol.json. Changes to Keel are allowed between runs. Missing, duplicate and incompatible baselines fail validation.

A failed scripted grade, a baseline regression or an unavailable pair fails the command. Live misses are recorded for analysis. Check classification and termination before attributing a failure to the model. A provider error is different from a bad answer. The task report includes all attempts. The pair table labels provider, harness and cancellation failures unavailable.

## Optional review

Include a rubric string to queue a second, advisory assessment in review.jsonl. Reviewers see the trial evidence without the deterministic score. Provide one JSONL record per queued run with run, boolean pass and a short reason, or ask an installed local model.

```sh
npm run eval:review -- traces/after traces/after/human.json --human verdicts.jsonl
npm run eval:review -- traces/live traces/live/judge.json --model qwen3-coder:30b
```

These outputs are separate. Review cannot turn a failed deterministic grade into a pass. A model judging its own work is a smoke test of the review path. Use independent review and calibration before relying on subjective grades.

## Regression workflow

1. Capture the smallest failure. Keep a fixed fixture and evidence requirement in the case.
2. Run it before a harness change. Preserve failures.
3. Rerun with the same suite and a baseline directory. Inspect requests, tokens, latency and the actual decisions.
4. Repeat with live models and separate held-out prompts. Add a scripted CI case for confirmed fixes. Keep trials with changed prompts or graders separate.
