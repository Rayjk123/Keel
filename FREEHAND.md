# Freehand challenge design

Challenges the claims in "Freehand: The Bitter Lesson Comes to Agent Harnesses"
(arXiv:2612.02442v1). The paper is MIT-licensed; the base system prompt used here
is reproduced verbatim and extended as described below.

---

## 1. Task set

### 8 multi-file find-cause tasks (new for this experiment)

Each task has 10–14 Python files in `files/`, a visible check at `files/check.py`
(also at `checks/check.py`), a strict hidden check at `hidden/check.py`, a
correct fix at `solution/<file>.py`, and a plausible wrong fix at `wrong/<file>.py`.
The bug is in one file; surrounding files are realistic context. `task.json` names
all files the model may change (`mayChange`).

| Task | Bug | Files |
|------|-----|-------|
| stale-price | Event subscription uses `.` separator instead of `_` | 14 |
| wrong-owner | Resource ownership check uses `!=` instead of `==` | 12 |
| missed-notify | Topic filter uses `==` instead of `startswith` | 13 |
| double-charge | Idempotency check placed after charge creation, not before | 14 |
| wrong-window | Rate-limit window divisor is `WINDOW_SECONDS - 1` instead of `WINDOW_SECONDS` | 12 |
| expired-token | Expired-token handler re-raises without calling refresh | 13 |
| silent-fail | File-load failure returns `0` silently instead of raising | 13 |
| off-by-one | Pagination cursor advances by `size - 1` instead of `size` | 12 |

### How tasks were chosen

The goal was tasks where:
- The bug fits in one sentence and is in one file, but requires reading several
  interdependent files to understand why the fix is correct
- A plausible wrong fix exists (tests the second half of the check)
- The visible check fails on the buggy code and passes on the fix
- The fault kind varies: event dispatch, auth/ownership, notification filtering,
  billing idempotency, rate limiting, token refresh, error propagation, pagination

Fault kinds covered: event dispatch, access control, string matching,
idempotency, arithmetic (off-by-one × 2), exception handling, error propagation.
Language: Python throughout (uniform to remove language-difficulty confounds).

### 8 pre-existing compare tasks

These single-function tasks were in the compare set before this experiment.
They remain in the eval so the final split includes diverse difficulty levels
and task kinds.

add-kelvin, count-errors, duration-parts, low-stock, missing-timeout,
page-edges, whole-cents, wrong-greeting

---

## 2. Five setups

| Name | System prompt | Bash timeout | Features on |
|------|--------------|-------------|-------------|
| `keel` | Keel default | 120 s fixed | checks=observe |
| `keel-meta` | Keel default | model-controlled | turn_meter |
| `minimal` | Freehand base (~180 w) | 120 s fixed | — |
| `minimal-meta` | Freehand base + meter footer | model-controlled | turn_meter |
| `freehand-full` | Freehand base + meter + transcript | model-controlled | turn_meter, editable_transcript |

---

## 3. Freehand prompts: source and changes

The base text common to all five setups is taken from arXiv:2612.02442v1 verbatim:

```
You are a coding agent. You run inside a minimal framework: one loop that
sends this conversation to you, executes the tools you call, and appends
their results. Nothing else is decided for you. How you approach the task,
how you use your context, and so on are all yours to manage. We do not
restrict how you complete the task; your goal is to complete it as
efficiently and accurately as possible, giving it your best effort.

Tool: bash.
```

The closing line ("When the task is done, reply without calling a tool…") is taken
from the paper without change.

### Editable-transcript paragraph changes (freehand-full)

Paper original:

> Your editable context is stored in /work/transcript.json. The framework
> writes it after every turn. You can edit it to remove, shorten or reorganize
> anything; if the file changes, your version is what gets sent next. Good
> context management should reduce overhead and remove irrelevant information
> from the context so you can stay more focused and do better work.

Our version:

> Your editable context is stored in /tmp/keel-transcript.json. The framework
> writes it after every tool result. You can edit it to remove, shorten or
> reorganize anything; if the file changes before the next turn, your version
> is what gets sent next. A malformed edit is rejected and the transcript is
> restored; the error is prepended to the next turn.

Word-by-word changes and reasons:

1. `/work/transcript.json` → `/tmp/keel-transcript.json`  
   `/work` is where `files/` contents are mounted; transcript is framework
   storage and must be outside the task workspace. `/tmp/keel-transcript.json`
   is confirmed accessible from bash in the sandbox (see §5).

2. "after every turn" → "after every tool result"  
   The framework updates the file after each tool execution, not after each
   assistant reply. "Every turn" is ambiguous; "every tool result" is precise.

3. "if the file changes" → "if the file changes before the next turn"  
   Tells the model the detection window explicitly: the check happens between
   tool execution and the next LLM request.

4. Removed: "Good context management should reduce overhead and remove
   irrelevant information from the context so you can stay more focused and do
   better work."  
   This sentence coaches the model toward using the feature. Keeping it would
   bias the measurement of whether the feature changes task success.

5. Added: "A malformed edit is rejected and the transcript is restored; the
   error is prepended to the next turn."  
   Documents the error-recovery behavior. Without this, the model cannot know
   whether a failed edit silently dropped edits or restored the prior state.

### Turn-meter footer paragraph changes (minimal-meta, keel-meta, freehand-full)

Paper original:

> After each turn the framework appends one line with the turn number, the
> current context size, tokens and cost so far, and elapsed time.

Our version:

> After each tool result the framework appends one line: turn number,
> prompt-token count for that request (ctx), cumulative input + output tokens,
> cost or "local", and elapsed seconds.

Changes:

1. "After each turn" → "After each tool result"  
   The footer is appended to the tool-result message, not after each assistant
   reply. Same precision fix as above.

2. "the current context size, tokens and cost so far, and elapsed time" →
   "turn number, prompt-token count for that request (ctx), cumulative input +
   output tokens, cost or \"local\", and elapsed seconds"  
   Matches the actual turn_meter output format exactly so the model can parse it.

---

## 4. Primary contrast and comparisons

**Primary contrast: keel-meta vs minimal-meta**

Both setups give the model the same usage signal (turn_meter). The only
difference is Keel's default system prompt and tool definitions versus the
~180-word Freehand baseline. This isolates prompt+tool verbosity.

**Secondary contrasts:**

| Pair | Isolates |
|------|----------|
| keel / minimal | Full Keel vs full minimal (combined signal) |
| minimal / minimal-meta | Effect of adding usage metadata |
| minimal-meta / freehand-full | Effect of adding editable transcript |

**Interaction test: keel-meta × task difficulty**

Compare the keel-meta advantage on the 8 multi-file tasks versus the
8 single-function tasks. If Keel's overhead adds more value on complex tasks
than simple ones, the keel-meta advantage should be larger on the multi-file
set. This tests whether harness verbosity scales with task difficulty.

---

## 5. Sandbox and transcript file

Confirmed by scripted-server tests in `test/freehand.test.ts`:

- **bash can read and write `/tmp`**: the editable-transcript tests write to
  `/tmp/keel-transcript.json` from a scripted bash call and read the result
  back in the same run (`test/freehand.test.ts`, "transcript.json is written
  to /tmp, not /work").

- **transcript is not cleared between tool calls**: the file is written after
  each tool execution and read before the next LLM request. No clearance step
  exists in the implementation (`features/native-tools.ts`). The scripted test
  "model edit is applied to the next request" demonstrates that edits made in
  one tool call survive to the next turn.

---

## 6. Statistical margin

**Sign-flip permutation test** across 16 compare tasks (8 multi-file + 8 original).

With 10 repetitions per task per setup and 16 tasks:
- 160 observations per setup
- Minimum detectable effect (80% power, α = 0.05, two-proportion z-test): ~15 pp
- Minimum sign-flip rejection threshold: 13+/16 tasks in the same direction
  (p ≈ 0.011 at p_task = 0.5)

The paper reports a ~5.1 pp overall advantage for the Freehand condition.
To detect effects of that size at 80% power requires N ≈ 272 task-setup
observations per arm. The pilot (10 reps) achieves 160 — insufficient for the
primary hypothesis but sufficient to surface any large effect (> 15 pp) and
to verify that the scripted-baseline smoke tests translate to live behavior
before committing to the full run.

**Full run threshold**: 20 repetitions per task per setup → 320 observations per
arm. Minimum detectable effect drops to ~12 pp. At 25 reps (400 observations),
MDE ≈ 10 pp. The coordinator must approve the full-run sample size after the
pilot.

---

## 7. Estimated hours

Time estimates use the per-run hard limit of 600 s (10 min) as the ceiling.
Actual live runs will be shorter. These will be revised after the pilot.

### Pilot (keel-meta vs minimal-meta, 10 reps × 16 tasks)

| Quantity | Value |
|----------|-------|
| Setups | 2 (keel-meta, minimal-meta) |
| Tasks | 16 |
| Reps | 10 |
| Runs | 320 |
| At 10 min/run sequential | 53 h |
| At 4 parallel | ~13 h |

### Full run (all 5 setups, 20 reps × 16 tasks)

| Quantity | Value |
|----------|-------|
| Setups | 5 |
| Tasks | 16 |
| Reps | 20 |
| Runs | 1600 |
| At 10 min/run sequential | 267 h |
| At 4 parallel | ~67 h |

Times will be updated with real measurements after the pilot. No live run
starts without coordinator go-ahead.

---

## 8. MIT notice

The base system prompt and experimental design are adapted from:

> Yoo, J. et al., "Freehand: The Bitter Lesson Comes to Agent Harnesses"
> arXiv:2612.02442v1 (2026). MIT License.

Verbatim text from the paper is used in the `minimal`, `minimal-meta`, and
`freehand-full` system prompts. Changes are documented in §3 above.
