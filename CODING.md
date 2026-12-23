# Coding features

Keel keeps these eight switches off by default. Use them independently in an existing trusted JSON config. For example, copy these fields into your local model config and adapt the test command to the project.

```json
{
  "features": {
    "instructions": true,
    "planning": { "control": "model" },
    "repository_map": true,
    "code_search": true,
    "working_memory": { "control": "hybrid" },
    "git": true,
    "test_feedback": { "control": "harness", "maxRetries": 2 },
    "self_review": true
  },
  "testCommand": ["npm", "test"]
}
```

A boolean true selects the first control in each row. False or control "off" disables it. FEATURES overrides the config in order. Both all and none reset these eight opt-ins. CLI --disable-features applies last.

| Switch         | Controls               | Behavior                                                                                                                                                                                                                |
| -------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| instructions   | harness, model         | Look up AGENTS.md from the workspace root to a path. Harness mode also injects root guidance and discovers nested rules on native file calls. A write encountering new rules must be retried.                           |
| planning       | model, harness         | Set up to 16 steps with earlier 1-based dependency IDs, complete steps and list state. Harness mode requires a plan before work and completion before submission. Step completion is self-reported.                     |
| repository_map | model, harness         | Request a bounded directory and path inventory. Harness mode also injects an initial snapshot.                                                                                                                          |
| code_search    | model                  | Search literal text or path globs. Symbol and reference modes use lexical heuristics and can miss definitions or count comments.                                                                                        |
| working_memory | model, hybrid, harness | Model mode provides set, get, list and delete for 12 session facts. Harness mode retains the last eight activity records. Hybrid does both. Plans and memory are reattached after compaction and stored in checkpoints. |
| git            | model                  | Inspect status, diff, staged changes and recent log. Undo requires a separate allowUndo flag.                                                                                                                           |
| test_feedback  | harness, model, hybrid | Harness mode tests on submission and returns failures for repair. Model mode exposes an on-demand tool. Hybrid does both.                                                                                               |
| self_review    | harness                | Ask the same model to review its draft and fix issues. Replaces the native confirmation prompt. Text mode requires resubmission.                                                                                        |

Try a read-only task with an existing model config.

```sh
FEATURES=+repository_map,+code_search node agent.ts --config profiles/qwen.json "Find the native tool loop and report its path."
```

Native mode uses tool schemas. Text mode accepts one fenced bash command such as `keel planning {"action":"list"}` per turn. Keel intercepts these built-ins. Ordinary shell commands do not trigger native file discovery or undo.

For more than one check, or a different path for each result, use a [verification graph](VERIFICATION.md) instead of `test_feedback`.

## Limits and trust

Run in a trusted checkout with appropriate process isolation. Tool exposure is not a sandbox. Shell, Git configuration, project instructions, test code and model-visible outputs all require care. Git status and diffs can include hidden paths and sensitive changes. Full traces, replay tapes and checkpoints may contain source or secrets.

- Inventory uses Git tracked and nonignored untracked files when available, otherwise a bounded directory walk. Hidden paths, common build and dependency directories, symlinks, hardlinks and files over 256 KiB are excluded. The inventory caps at 4,096 entries. Search stops at 50 hits or about eight million characters. Check partial and truncation markers.
- Guidance is clipped to 1,800 characters per file. Native discovery keeps eight nested rules. Split patches spanning more than 32 paths or eight new scoped rules. Paths deeper than 31 segments exceed the lookup limit. Inspect longer guidance directly.
- To opt into local recovery set `"git": {"control":"model","allowUndo":true}`. Undo restores the pre-edit text of the latest eligible native write or edit to an existing file only if the current text still matches its post-edit snapshot. A newer successful mutation invalidates the snapshot. It is process-local, does not restore creations or patches, and never resets the index. Avoid concurrent writers.
- testCommand is a fixed argv array. The model cannot supply arguments to this tool. A test run has a 120-second timeout and counts against tool limits. Automatic failures allow two repairs by default, configurable from zero to five. A passing public test still requires any independent verify command. Keep private verifier details out of public output.
- Replay consumes recorded observations without rerunning tests or Git. Changing a coding policy invalidates replay. Checkpoint identity includes the configured test command digest.

## Reviewing behavior

```sh
npm run eval:coding -- --out traces/coding --baseline eval/baselines/coding.json
npm run eval:coding -- --tier E1 --task code-search --model qwen --out traces/local-search
npm run traces -- traces
```

Use fresh output directories. Open traces/index.html and compare runs in Features and the event timeline. Metrics include coding.action events with action, feature and bounded metadata. Inspect each trial's effective policy before comparing results.

The offline suite adds eight disabled probes and five scripted variants per enabled feature. It checks observable actions and results, including a real temporary Git diff and a failing test followed by repair and rerun. The live command runs a single guarded Ollama case. The guard restricts tools to the fixture and checks exact answers. A failure can reflect formatting, a blocked action or missing behavioral evidence. These checks establish mechanics and instruction following. Estimating benefit requires paired on/off runs on the same independent tasks and model with matched budgets.

## Completion policy

Set one top-level JSON field in a model config, for example `"completionPolicy": "preserve_format"`. Leaving it out keeps native mode on `summary` and text mode on `none`. The existing `features.self_review` switch still selects `self_review` when enabled. Omit that switch when comparing policies. Contradictory settings fail at session startup.

| Policy            | After a proposed answer                                            |
| ----------------- | ------------------------------------------------------------------ |
| `none`            | Accept the first submission that satisfies required gates.         |
| `summary`         | Ask for a short completion summary.                                |
| `preserve_format` | Ask for confirmation using the task's original answer format.      |
| `self_review`     | Ask the same model to review the proposed solution and fix issues. |

Native mode treats a tool-free answer as a submission. Text mode still requires the submission command and asks for a second submission when confirmation is enabled. An intervening tool call restarts confirmation. Required planning, public tests, independent verification and request budgets still apply. Trace manifests and the comparison viewer expose the policy. Replays restore it and reject mismatched overrides. A checkpoint with pending confirmation must resume with the same policy.

See the [completion experiment](eval/results/completion-v1/README.md) for the trial protocol and measured results.
