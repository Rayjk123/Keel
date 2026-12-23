# Measuring harness features

Hold the task and model fixed and vary the policy. Use [lab.json](lab.json) for an offline example. The CI suite exercises an exact answer, file lookup, memory set/get and recovery from a missing file. Two rounds cover eight combinations of tool visibility, delegated activation and confirmation. Each trial uses an empty temporary workspace with a fresh fixture. A successful answer needs the expected tool evidence and a normal stop. Scripted replies test the plumbing. They cannot show which policy helps a real model.

```sh
npm run lab -- --registry
npm run lab -- eval/lab.json traces/my-study
npm run traces -- traces/my-study
```

Open `traces/index.html`. The Features tab shows direct resource use. Compare runs to see the policy differences. The study directory contains a protocol and schedule, a runnable config per condition, per-run metrics traces, verification files, results.jsonl, analysis.json and report.md. Keep these together. Use a new output directory for each run.

For live work, replace `scripted` in a copy with an installed `ollama/<exact-tag>` and append `--live` to the lab command. The runner checks the local tag and records its digest. It uses loopback, temperature zero and a 768-token generation cap. It restricts calls to fixture reads, search, memory and Keel controls. The lab excludes test and verification commands. This is a small behavioral suite. Use the benchmark adapters for repository-scale tasks. Live scores are recorded without imposing a pass threshold.

## Configure one agent

Use a JSON file with `--config`. For example,

```json
{
  "features": {
    "context_management": { "control": "harness", "strategy": "truncate", "threshold": 0.7 },
    "working_memory": { "control": "model", "architecture": "recent", "capacity": 4 },
    "code_search": true
  },
  "activation": ["code_search"],
  "recovery": { "trigger": "stall", "strategy": "replan", "attempts": 1 },
  "completionPolicy": "preserve_format"
}
```

- Context supports balanced staged trimming and compaction, truncate without summaries, or summarize without staged trims. Automatic thresholds range from 0.2 to 0.95 and reserve reply space. Hybrid control waits for its fallback threshold. Model control leaves context edits to the model.
- Memory is per session. Pinned rejects overflow. Recent evicts the least recently written fact. Recall injects up to three facts ranked by word overlap and recency, with the full store available by key. Capacity is 1–12 facts for model and hybrid control.
- Activation starts the listed model-controlled tools hidden. The native keel schema advertises the allowlist. Activate or deactivate changes availability next turn. Delegation cannot enable a disabled capability or grant shell, git or test privileges.
- Recovery allows 1–5 interventions on stall, tool_error, test_failure or invalid_tool_call. The last trigger requires native retry and an explicit [protocol adapter](../protocols/README.md). No model name enables it automatically. Retry and replan prompt the model without rerunning the failed operation. Rollback requires automatic test feedback, test_failure and explicit git allowUndo. It can restore one unchanged native overwrite or edit in the same process. A later mutation attempt invalidates that target. The snapshot is in memory only. Test retries and session budgets still apply.

- `systemPrompt`, `tools.native` and `textReplies` choose the prompt, the native tool set and how text replies are read. Sweep them by those names. `completionPolicy` stays separate, so `none` works with any of them.

## Interpret the measurements

Each sweep key is a config path. Null removes a setting. Axes are sorted, and each zero-based level follows its order in the JSON. The seed randomizes condition order within model, task and round. It does not seed model sampling. The runner caps the product at 4,096 trials. Analysis rejects duplicate or incomplete schedules. Each interaction is the difference of pass-rate differences, p11 − p10 − p01 + p00, using the first two levels and averaging over remaining axes. Report all cells and repeat on held-out tasks before inferring effects.

Rescues and regressions compare the first answer with the final outcome only when a confirmation or self-review request ran. Other drafts are ungraded. Reported tokens are summed over each cell. Partial means some requests lacked usage. Zero with missing usage is unknown. Timing includes local contention.

Programmatic callers can pass `hooks: [signal => ...]` to execute. Frozen signals cover start, schema, before/after model and tool calls, decisions and finish. Handlers receive labels and counters. Keep them fast. Errors are isolated, and asynchronous observers are not awaited. The returned resources group requests by their immediate cause, including summaries and follow-ups. Shared reasoning stays with the agent. Prompt and schema byte counts measure repeated exposure. They are neither token counts nor estimates of causal cost. Replay uses zero elapsed time. New checkpoints retain counters.

## Independent checks

```sh
npm run lab:reference -- traces/reference-short
npm run lab:reference -- traces/reference-edit --edit
npm run propose -- devstral:24b TASK.txt traces/new-candidate
```

The reference commands use an authenticated Codex CLI and send synthetic tasks to Sol. See the [paired results and limitations](results/sol-reference/README.md). The proposal command allows a local model to read, edit and write only candidate.ts in a new directory. The public gate checks syntax without running the generated module. Review it before importing it. Keep independent tests, grading and integration outside the proposal workspace.
