# TB 2.0 Study — Arm Comparison

Three arms, same model (DeepSeek V4.1 Flash via OpenRouter), same task.
Differences verified by tracing the Keel code paths for each profile.

## Arms

| Arm                       | Profile                               | Features changed from default                                                                                                            |
| ------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| B (default)               | `deepseek-openrouter.json`            | —                                                                                                                                        |
| bare                      | `deepseek-bare.json`                  | reasoning_replay, cut_off_retry, context_management, loop_detection, progress_detection, adaptive_retry, completion_verification all OFF |
| C (no-context-management) | `deepseek-no-context-management.json` | context_management OFF                                                                                                                   |

All arms: `native_tools=true`, `streaming=true`, `maxSteps=2000`, `limits.requests=2000`, no milliseconds limit.

## What the model receives at each key moment

### System prompt

**All 3 arms: identical.** `systemPromptFor()` returns `NATIVE_SYSTEM` for all native tool modes. No feature flag is checked.

```
Use the tools to explore, change files, run programs and check your work:
- read to look at a file, and bash for everything else you need to run.
- edit to change part of a file, patch to change several places or files at once,
  and write to create a file or replace one completely.
- You can call several tools in one reply when they don't depend on each other.
[plus task-specific finish instructions]
```

### Tool definitions

**All 3 arms: identical.** Tools come from the TOOLS constant (bash, read, write, edit, patch) and task-provided tools. No feature flag gates any tool. `skills_support=false` in all arms, so no skill tools.

### After a no-tool-call finish (completionPolicy="summary" / CONFIRM_DONE)

**All 3 arms: identical.** When the model replies without a tool call, all arms push:

```
You replied without calling a tool. If the task is finished, reply once more with
a short summary and no tool call. If there is more to do, continue by calling a tool.
```

This is from `completionPolicy="summary"`, not from `completion_verification`. Even in bare (completion_verification=false), CONFIRM_DONE fires. CONFIRM_DONE is a policy, not a feature switch — it is the same in all arms.

### After context threshold

This is where arms B and C differ, and where bare differs from both.

**Default arm (B):** context_management fires:

1. _Trim_ at 50–80% of the 128K window: early messages removed in-place. The model no longer sees the beginning of the conversation.
2. _Compact_ when trim is insufficient: model receives the COMPACT prompt ("The conversation is about to outgrow..."), replies with a summary, and all history is replaced with `resumeFrom(summary) + latest step`.

**Bare and no-context-management (C) arms:** context grows unchecked. At the native model limit (~128K tokens for DeepSeek V4.1 Flash), the API returns a context_length_exceeded error, which stops the run.

### After a cut-off reply (finish="length")

**Default and no-context-management (C) arms:** `cut_off_retry=true`. The CUT_OFF message is injected:

```
Your reply hit the output token limit and was cut off, so none of it was run.
Reply again more briefly: think less before acting and write large files in smaller pieces.
```
The model retries.

**Bare arm:** `cut_off_retry=false`. No CUT_OFF message is injected; the incomplete reply is taken as-is. If tool calls were partially formed, the execution will likely fail or behave unexpectedly.

### Reasoning in conversation history

**Default and no-context-management (C) arms:** `reasoning_replay=true`. The model's `<thinking>` tokens from each step appear in the conversation history sent on the next step. The model can see its own prior reasoning.

**Bare arm:** `reasoning_replay=false`. Reasoning tokens are stripped from history. Each step, the model only sees its previous _action_ outputs, not its reasoning.

### On retryable errors (rate limit, 503, etc.)

**Default and no-context-management (C) arms:** `adaptive_retry=true`. Keel retries with backoff on 429 and 5xx errors.

**Bare arm:** `adaptive_retry=false`. An error immediately stops the run.

## Summary table

| What model sees                | Default (B)                | No-ctx-mgmt (C) | Bare              |
| ------------------------------ | -------------------------- | --------------- | ----------------- |
| System prompt                  | NATIVE_SYSTEM              | NATIVE_SYSTEM   | NATIVE_SYSTEM     |
| Tool definitions               | bash,read,write,edit,patch | same            | same              |
| CONFIRM_DONE on no-tool finish | ✓                          | ✓               | ✓                 |
| Context trim / compact         | ✓                          | ✗ → overflow    | ✗ → overflow      |
| CUT_OFF retry on length        | ✓                          | ✓               | ✗ → partial taken |
| Reasoning in history           | ✓                          | ✓               | ✗                 |
| Adaptive retry on errors       | ✓                          | ✓               | ✗                 |

## What bare vs default can show

Bare removes reasoning replay, cut_off_retry, context_management, adaptive_retry, loop_detection, progress_detection, and completion_verification. These features were chosen as "switchable" because they do not change the task description or core tools. If default scores higher than bare, the difference is the combined value of all those features. If they score the same, those features add nothing on TB 2.0.

The no-context-management arm isolates one feature with known mechanical impact (confirmed from calibration: 3 compaction runs, 9 trim runs in 30 calibration tasks).

## Task timeouts

Timeouts come from task.toml `agent.timeout_sec`; this script passes no timeout override to `harbor run`.

| Timeout | h | Tasks (count) |
| ------- | -- | ------------- |
| 600 s | 0.17 h | modernize-scientific-stack (1) |
| 750 s | 0.21 h | overfull-hbox (1) |
| 900 s | 0.25 h | 34 tasks (majority) |
| 1200 s | 0.33 h | break-filter-js-from-html, code-from-image, large-scale-text-editing (3) |
| 1800 s | 0.50 h | 13 tasks |
| 2400 s | 0.67 h | compile-compcert (1) |
| 3600 s | 1.00 h | fix-ocaml-gc, install-windows-3.11, mteb-leaderboard, regex-chess, reshard-c4-data, train-fasttext (6) |
| 12000 s | 3.33 h | build-pov-ray (1) |

Sum = 94950 s = 26.4 h per arm. 3-arm worst case = 284850 s ≈ 79 h serial.

## Power analysis

From calibration (10 tasks × 3 runs, all arms equivalent):

- 24/30 = **80% pass rate**
- 4/10 tasks had mixed results (1 or 2 passes out of 3 independent runs)
- 6/10 tasks passed all 3 runs; 0/10 failed all 3 runs

This was on 10 easy calibration tasks. TB 2.0 tuning set (60 tasks) includes harder tasks.
Assuming p̄ ≈ 0.70 for TB 2.0 and independence between arms:

**McNemar's paired test, α = 0.05 (two-sided), 20pp effect (feature arm at 50%):**

| Repeats per arm | Tasks compared | Expected discordants | Power (20pp) | Power (10pp) |
| --------------- | -------------- | -------------------- | ------------ | ------------ |
| 1               | 60             | ~25                  | ~57%         | ~12%         |
| 2               | 60             | ~50                  | ~80%         | ~25%         |
| 3               | 60             | ~75                  | ~92%         | ~40%         |

**One round (1 repeat per arm) is a screen, not a finding:**

- Adequate power (~57%) to detect a 20pp+ effect
- Poor power (~12%) for a 10pp effect
- Call the result a screen: a positive result needs a second round to confirm

For context_management specifically: calibration showed it affects 12/30 runs (3 compaction + 9 trim) in a 10-task set. If the effect is real but only acts on tasks with high context pressure (~40% of tasks), and reduces pass rate by 50% on those tasks, the effective study-level difference would be ~20pp — detectable in 1 round.
