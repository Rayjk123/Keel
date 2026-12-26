#!/usr/bin/env bash
# TB 2.0 study: DeepSeek V4.1 Flash on 60 TB 2.0 tuning tasks via OpenRouter (key 1).
# Three arms: default (B), bare (all switchable features off), no-context-management (C).
#
# Task split: bench/subsets/terminal-bench-2.0-tuning.txt (60 tasks, seed=42).
# bench/subsets/terminal-bench-2.0-held-out.txt (29 tasks) are reserved for a final test
# and are REFUSED here unless --final-test is passed.
#
# Timing: timeouts vary 600–12000s across tasks (sum 94950s = 26.4h per arm).
# Worst case 3 arms = 284850s ≈ 79h serial. Longest task: build-pov-ray 12000s (3.33h).
# No timeout override in this script — harbor reads agent.timeout_sec from task.toml.
# Expected case at ~28% utilisation (from calibration): ~22h.
#
# Budget stop: reads REAL spend from the OpenRouter key-info endpoint before each arm.
# Stops with exit code 2 if total spend >= COST_LIMIT_USD. Records tasks that could not
# run as "not_run" so they are never counted as failures.
#
# Usage (from repo root):
#   caffeinate bash bench/run-tb20-study.sh [--dry-run] [--final-test]
#
# Options:
#   --dry-run           Exercises the budget-stop, key-scan, and held-out guard with fake data.
#   --final-test        Allow held-out tasks (requires explicit flag; not for tuning runs).
#   COST_LIMIT_USD      Default 15.00. Stop before any arm that would exceed this.
#   OPENROUTER_KEY_FILE Default ~/.openrouter-1.env.
#   TASK_ORDER_SEED     Default 42. Controls arm-order rotation per task.

set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$PATH"
export PYTHONPATH="$PWD/bench"

DRY_RUN=false
FINAL_TEST=false
for arg in "$@"; do
  [[ "$arg" == "--dry-run" ]] && DRY_RUN=true
  [[ "$arg" == "--final-test" ]] && FINAL_TEST=true
done

COST_LIMIT_USD="${COST_LIMIT_USD:-15.00}"
PER_RUN_FLAG_USD="${PER_RUN_FLAG_USD:-1.00}"   # flag but don't kill
KEY_FILE="${OPENROUTER_KEY_FILE:-$HOME/.openrouter-1.env}"
TASK_ORDER_SEED="${TASK_ORDER_SEED:-42}"
BENCH_PYTHON="${BENCH_PYTHON:-}"
if [ -z "$BENCH_PYTHON" ]; then
  if [ -x bench/.venv/bin/python ]; then BENCH_PYTHON=bench/.venv/bin/python; else BENCH_PYTHON=python3; fi
fi

if [ ! -f "$KEY_FILE" ]; then
  echo "ERROR: key file $KEY_FILE not found" >&2; exit 1
fi
# shellcheck disable=SC1090
source "$KEY_FILE"
if [ -z "${OPENROUTER_API_KEY:-}" ]; then
  echo "ERROR: OPENROUTER_API_KEY not set in $KEY_FILE" >&2; exit 1
fi
export KEEL_API_KEY="$OPENROUTER_API_KEY"
export KEEL_BASE_URL="https://openrouter.ai/api/v1"

MODEL="${MODELS:-openrouter/deepseek/deepseek-v4.1-flash-1214}"
RUN="${RUN:-${MODEL//\//-}}"
OUT="runs/tb20-study/$RUN/terminal-bench-2.0"
NOT_RUN_LOG="runs/tb20-study/$RUN/terminal-bench-2.0-not-run.txt"
# Image-not-cached tasks — separate from other failures, rerunnable after prefetch
ENV_NOT_READY_LOG="runs/tb20-study/$RUN/terminal-bench-2.0-image-not-cached.txt"
INTERRUPTED_LOG="runs/tb20-study/$RUN/terminal-bench-2.0-interrupted.txt"

# -- Profiles per arm --
PROFILE_B="profiles/deepseek-openrouter.json"
PROFILE_BARE="profiles/deepseek-bare.json"
PROFILE_C="profiles/deepseek-no-context-management.json"
for p in "$PROFILE_B" "$PROFILE_BARE" "$PROFILE_C"; do
  [ -f "$p" ] || { echo "ERROR: profile $p not found" >&2; exit 1; }
done

# -- Task lists --
TUNING_LIST="bench/subsets/terminal-bench-2.0-tuning.txt"
HELD_OUT_LIST="bench/subsets/terminal-bench-2.0-held-out.txt"
[ -f "$TUNING_LIST" ] || { echo "ERROR: $TUNING_LIST not found" >&2; exit 1; }
[ -f "$HELD_OUT_LIST" ] || { echo "ERROR: $HELD_OUT_LIST not found" >&2; exit 1; }

# -- Held-out guard: fail if a task appears in held-out list (unless --final-test) --
check_held_out() {
  local task="$1"
  if grep -qx "$task" "$HELD_OUT_LIST" 2>/dev/null; then
    if "$FINAL_TEST"; then
      echo "  NOTE: $task is a held-out task; running because --final-test is set"
    else
      echo "ERROR: task '$task' is in the held-out set. Pass --final-test to override." >&2
      exit 4
    fi
  fi
}

# -- Real spend from the OpenRouter key-info endpoint --
real_spend_usd() {
  local attempt result val
  for attempt in 1 2 3; do
    result=$(curl -s --max-time 10 \
      -H "Authorization: Bearer $OPENROUTER_API_KEY" \
      "https://openrouter.ai/api/v1/auth/key" 2>/dev/null) || { sleep 2; continue; }
    val=$(echo "$result" | python3 -c "
import json, sys
try:
    d = json.load(sys.stdin)
    data = d.get('data', d)
    used = data.get('usage')
    print(f'{float(used):.6f}' if used is not None else 'error')
except Exception:
    print('error')
" 2>/dev/null) || val="error"
    if [[ "$val" != "error" ]]; then echo "$val"; return; fi
    sleep 2
  done
  echo "error"
}

# Check a spend figure against the limit. Fails CLOSED on error.
check_limit() {
  local spend="$1"
  if [[ "$spend" == "error" ]]; then
    echo "ERROR: key-info endpoint unreachable after 3 retries; stopping to avoid runaway spend" >&2
    return 1
  fi
  python3 -c "exit(0 if float('$spend') < float('$COST_LIMIT_USD') else 1)" 2>/dev/null
}

# Docker image for a task
docker_image_for_task() {
  local task="$1"
  find ~/.cache/harbor/tasks -name "task.toml" -path "*/$task/task.toml" \
    -exec grep -h "docker_image" {} \; 2>/dev/null \
    | head -1 | sed "s/.*= *\"//;s/\".*//"
}

ensure_image() {
  # During the round, only check local cache — do NOT pull.
  # Pre-fetch all images with bench/prefetch-images.sh before starting the round.
  local img="$1"
  if [ -z "$img" ]; then return 0; fi
  if docker image inspect "$img" >/dev/null 2>&1; then return 0; fi
  echo "  image $img not in local cache — skipping (run prefetch-images.sh first)" >&2
  return 1
}

# Arm order rotation with fixed seed
arm_order_for_task() {
  local task_idx="$1"
  python3 -c "
import random
rng = random.Random($TASK_ORDER_SEED)
arms = ['B','bare','C']
perms = []
while len(perms) < 100:
    p = arms[:]
    rng.shuffle(p)
    perms.append(tuple(p))
print(' '.join(perms[$task_idx]))
"
}

if "$DRY_RUN"; then
  echo "=== DRY RUN ==="
  export OPENROUTER_API_KEY="sk-or-dryrun-fake-key-for-testing-only"

  echo "1. Budget stop (fake spend=14.99, limit=15.00):"
  ORIG_LIMIT="$COST_LIMIT_USD"; COST_LIMIT_USD="15.00"
  if check_limit "14.99" 2>/dev/null; then
    echo "  PASS: 14.99 < 15.00"
  else
    echo "  FAIL: should not have stopped"
  fi
  COST_LIMIT_USD="$ORIG_LIMIT"

  echo "2. Budget stop (fake spend=15.00, limit=15.00):"
  ORIG_LIMIT="$COST_LIMIT_USD"; COST_LIMIT_USD="15.00"
  if check_limit "15.00" 2>/dev/null; then
    echo "  FAIL: should have stopped at limit"
  else
    echo "  PASS: stopped at spend=limit"
  fi
  COST_LIMIT_USD="$ORIG_LIMIT"

  echo "3. Fail-closed (endpoint error):"
  if check_limit "error" 2>/tmp/check_limit_err.txt; then
    echo "  FAIL: should have stopped"
  else
    echo "  PASS: stopped on error ($(head -1 /tmp/check_limit_err.txt))"
  fi

  echo "4. Key scan:"
  TMPDIR_TEST=$(mktemp -d)
  echo "output containing sk-or-dryrun-fake-key-for-testing-only here" > "$TMPDIR_TEST/keel.txt"
  found=$(grep -rl "$OPENROUTER_API_KEY" "$TMPDIR_TEST" 2>/dev/null || true)
  if [ -n "$found" ]; then
    echo "  PASS: key found and would be redacted"
  else
    echo "  FAIL: key not found"
  fi
  rm -rf "$TMPDIR_TEST"

  echo "5. Arm rotation (first 3 tasks):"
  for i in 0 1 2; do echo "  task $i: $(arm_order_for_task $i)"; done

  echo "6. Held-out guard (a held-out task should fail without --final-test):"
  HELD_SAMPLE=$(head -1 "$HELD_OUT_LIST")
  if ( check_held_out "$HELD_SAMPLE" ) 2>/tmp/held_out_err.txt; then
    echo "  FAIL: should have rejected held-out task $HELD_SAMPLE"
  else
    echo "  PASS: rejected held-out task ($(head -1 /tmp/held_out_err.txt))"
  fi

  echo "7. Tuning list tasks (60):"
  echo "  $(wc -l < "$TUNING_LIST" | tr -d ' ') tasks in $TUNING_LIST"

  echo ""; echo "Dry run complete."; exit 0
fi

WORKERS=1  # serial: OpenRouter rate limits and sequential tasks

echo "TB 2.0 study: model=$MODEL"
echo "Output: $OUT"
echo "Cost limit: \$$COST_LIMIT_USD (flag per-arm if >\$$PER_RUN_FLAG_USD)"
echo "Task arm-order seed: $TASK_ORDER_SEED"
echo "Final-test mode: $FINAL_TEST"
echo ""

mkdir -p "$OUT"
mkdir -p "$(dirname "$NOT_RUN_LOG")"
: > "$NOT_RUN_LOG"
: > "$ENV_NOT_READY_LOG"
: > "$INTERRUPTED_LOG"

# Record PID for pause/resume control
echo $$ > "$OUT/run.pid"

# Pause/resume: touch $OUT/pause to pause after the current arm finishes.
# Resume: run this script again with the same --run name; completed arms are skipped.
PAUSE_FILE="$OUT/pause"

# Record commit so results are traceable to exact code
GIT_COMMIT=$(git -C "$(dirname "$0")/.." rev-parse HEAD 2>/dev/null || echo "unknown")
echo "Keel commit: $GIT_COMMIT"
echo "{\"keel_commit\":\"$GIT_COMMIT\",\"model\":\"$MODEL\",\"started_at\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}" \
  > "$OUT/run-metadata.json"

# Read tuning task list (60 tasks) — bash 3.2 compat (no mapfile)
TASKS=()
while IFS= read -r line; do TASKS+=("$line"); done < "$TUNING_LIST"
echo "Tasks to run: ${#TASKS[@]}"

SPEND_BEFORE_RUN=$(real_spend_usd)
echo "Spend at start: \$$SPEND_BEFORE_RUN"

NOT_RUN=()
TOTAL_INPUT_TOKENS=0
TOTAL_OUTPUT_TOKENS=0
ENV_ERRORS_CONSECUTIVE=0

for i in "${!TASKS[@]}"; do
  TASK="${TASKS[$i]}"

  # Guard against accidentally running held-out tasks
  check_held_out "$TASK"

  SPEND_NOW=$(real_spend_usd)
  echo ""
  echo "[$((i+1))/${#TASKS[@]}] Task: $TASK | Spend so far: \$$SPEND_NOW"

  if ! check_limit "$SPEND_NOW"; then
    echo "COST LIMIT REACHED (\$$SPEND_NOW >= \$$COST_LIMIT_USD), stopping." >&2
    for j in "${!TASKS[@]}"; do
      [[ $j -ge $i ]] && { NOT_RUN+=("${TASKS[$j]}"); echo "${TASKS[$j]}" >> "$NOT_RUN_LOG"; }
    done
    break
  fi

  TASK_ARMS=$(arm_order_for_task "$i")
  echo "  Arm order: $TASK_ARMS"

  TASK_IMG=$(docker_image_for_task "$TASK")
  IMAGE_READY=true
  if [ -n "$TASK_IMG" ]; then
    if ! ensure_image "$TASK_IMG"; then
      IMAGE_READY=false
      echo "  WARNING: image unavailable for $TASK — all 3 arms will be not_run" >&2
    fi
  fi

  BUDGET_EXCEEDED=false
  for ARM in $TASK_ARMS; do
    SPEND_NOW=$(real_spend_usd)
    if ! check_limit "$SPEND_NOW"; then
      echo "COST LIMIT REACHED mid-task (\$$SPEND_NOW >= \$$COST_LIMIT_USD)" >&2
      BUDGET_EXCEEDED=true; break
    fi

    case "$ARM" in
      B)    ARM_PROFILE="$PROFILE_B" ;;
      bare) ARM_PROFILE="$PROFILE_BARE" ;;
      C)    ARM_PROFILE="$PROFILE_C" ;;
    esac

    ARM_OUT="$OUT/$TASK/$ARM"
    mkdir -p "$ARM_OUT"

    # Skip only fully-completed arms (.done written by this script on harbor exit 0)
    if [ -f "$ARM_OUT/.done" ]; then
      echo "  arm $ARM: done marker found — skipping" >&2
      continue
    fi

    # Pause between arms if requested (touch $OUT/pause to pause after this arm)
    if [ -f "$PAUSE_FILE" ]; then
      echo "  PAUSED at $TASK/$ARM (pause file found: $PAUSE_FILE)" >&2
      echo "  Remove the pause file and re-run this script with the same --run name to resume." >&2
      exit 0
    fi

    # Disk guard: pause if /System/Volumes/Data drops below 8 GiB
    FREE_GIB=$(df -g /System/Volumes/Data 2>/dev/null | awk 'NR==2{print $4}')
    if [ -n "$FREE_GIB" ] && [ "$FREE_GIB" -lt 8 ]; then
      echo "  DISK GUARD: only ${FREE_GIB} GiB free on Data volume — pausing round" >&2
      touch "$PAUSE_FILE"
      echo "  Remove the pause file after freeing disk and re-run with the same --run name to resume." >&2
      exit 0
    fi

    echo "  Running arm $ARM (profile: $ARM_PROFILE)"
    ARM_HAD_ENV_ERROR=false
    # ARM_HAD_DOCKER_ERROR is a stricter flag: only set when Docker itself failed,
    # not when an image was simply not cached. Used for consecutive-failure detection.
    ARM_HAD_DOCKER_ERROR=false

    if ! "$IMAGE_READY"; then
      echo "  arm $ARM: image not cached — marking as image-not-cached (re-run after prefetch)" >&2
      echo "$TASK/$ARM" >> "$ENV_NOT_READY_LOG"
      ARM_HAD_ENV_ERROR=true
      # Do NOT set ARM_HAD_DOCKER_ERROR — missing image is not a Docker failure
    else
      # Docker health check: stop the round if Docker is not responding
      if ! docker info >/dev/null 2>&1; then
        echo "ERROR: Docker not responding before $TASK/$ARM — stopping round." >&2
        echo "$TASK/$ARM" >> "$INTERRUPTED_LOG"
        for j in "${!TASKS[@]}"; do
          [[ $j -gt $i ]] && { echo "${TASKS[$j]}" >> "$NOT_RUN_LOG"; }
        done
        break 2
      fi

      HARBOR_OUT_TMP=$(mktemp)
      HARBOR_EXIT=0
      KEEL_PROFILE="$ARM_PROFILE" harbor run \
        -d terminal-bench@2.0 \
        -a keel_agent:KeelAgent \
        -m "$MODEL" \
        -n "$WORKERS" \
        -i "$TASK" \
        -o "$ARM_OUT" \
        --job-name "tb20-$TASK-$ARM" 2>&1 | tee "$HARBOR_OUT_TMP" || HARBOR_EXIT=$?

      if [ "$HARBOR_EXIT" -ne 0 ]; then
        # Check if Docker is still up — if not, this was an interruption
        if ! docker info >/dev/null 2>&1; then
          echo "  arm $ARM: Docker went away mid-run — marking as interrupted" >&2
          echo "$TASK/$ARM" >> "$INTERRUPTED_LOG"
          ARM_HAD_ENV_ERROR=true
          rm -f "$HARBOR_OUT_TMP"
          # Stop the round; Docker is gone, all further runs would fail
          for j in "${!TASKS[@]}"; do
            [[ $j -gt $i ]] && { echo "${TASKS[$j]}" >> "$NOT_RUN_LOG"; }
          done
          break 2
        elif grep -q "EnvironmentStartTimeoutError\|EnvironmentStartError\|Could not resolve container" "$HARBOR_OUT_TMP" 2>/dev/null; then
          echo "  arm $ARM: environment failed to start — marking as env-start-failure (rerunnable)" >&2
          echo "$TASK/$ARM" >> "$ENV_NOT_READY_LOG"
          ARM_HAD_ENV_ERROR=true
          ARM_HAD_DOCKER_ERROR=true
        else
          echo "  arm $ARM: harbor exited $HARBOR_EXIT — marking as not_run" >&2
          echo "$TASK/$ARM" >> "$NOT_RUN_LOG"
        fi
      else
        # harbor exited 0 — write .done only if trial has reward_valid:true
        # (harbor may exit 0 with an errored/ungraded trial)
        GRADED=$(ARM_OUT="$ARM_OUT" TASK="$TASK" ARM="$ARM" python3 -c "
import json, glob, sys, os
arm_out = os.environ['ARM_OUT']
task = os.environ['TASK']
arm = os.environ['ARM']
pat = f'{arm_out}/tb20-{task}-{arm}/*/result.json'
for f in glob.glob(pat):
    try:
        r = json.load(open(f))
        if r.get('reward_valid') is True:
            print('yes'); sys.exit(0)
    except Exception:
        pass
print('no')
")
        if [ "$GRADED" = "yes" ]; then
          touch "$ARM_OUT/.done"
          echo "  arm $ARM: graded result confirmed (.done written)" >&2
        else
          # Check if this was an infrastructure failure (Docker died before verifier ran).
          # If so, rename the existing job dir and retry once so harbor creates a fresh trial.
          INFRA_FAIL=$(ARM_OUT="$ARM_OUT" TASK="$TASK" ARM="$ARM" python3 -c "
import json, glob, sys, os
arm_out = os.environ['ARM_OUT']
task = os.environ['TASK']
arm = os.environ['ARM']
job_dir = f'{arm_out}/tb20-{task}-{arm}'
for log_path in glob.glob(f'{job_dir}/*/trial.log'):
    try:
        content = open(log_path).read()
        if 'Cannot connect to the Docker daemon' in content:
            print('yes'); sys.exit(0)
    except Exception:
        pass
print('no')
")
          if [ "$INFRA_FAIL" = "yes" ]; then
            INFRA_TS=$(date +%s)
            OLD_JOB="$ARM_OUT/tb20-$TASK-$ARM"
            mv "$OLD_JOB" "${OLD_JOB}-infra-${INFRA_TS}" 2>/dev/null && \
              echo "  arm $ARM: Docker infra failure — renamed job dir, retrying once" >&2 || \
              echo "  arm $ARM: Docker infra failure — could not rename job dir, adding to not-run" >&2
            if [ ! -d "$OLD_JOB" ]; then
              HARBOR_RETRY_TMP=$(mktemp)
              HARBOR_RETRY_EXIT=0
              KEEL_PROFILE="$ARM_PROFILE" harbor run \
                -d terminal-bench@2.0 \
                -a keel_agent:KeelAgent \
                -m "$MODEL" \
                -n "$WORKERS" \
                -i "$TASK" \
                -o "$ARM_OUT" \
                --job-name "tb20-$TASK-$ARM" 2>&1 | tee "$HARBOR_RETRY_TMP" || HARBOR_RETRY_EXIT=$?
              if grep -q "$OPENROUTER_API_KEY" "$HARBOR_RETRY_TMP" 2>/dev/null; then
                echo "SECURITY: API key found in retry harbor output — stopping" >&2
                rm -f "$HARBOR_RETRY_TMP"; exit 3
              fi
              rm -f "$HARBOR_RETRY_TMP"
              if [ "$HARBOR_RETRY_EXIT" -eq 0 ]; then
                GRADED2=$(ARM_OUT="$ARM_OUT" TASK="$TASK" ARM="$ARM" python3 -c "
import json, glob, sys, os
arm_out = os.environ['ARM_OUT']
task = os.environ['TASK']
arm = os.environ['ARM']
pat = f'{arm_out}/tb20-{task}-{arm}/*/result.json'
for f in glob.glob(pat):
    try:
        r = json.load(open(f))
        if r.get('reward_valid') is True:
            print('yes'); sys.exit(0)
    except Exception:
        pass
print('no')
")
                if [ "$GRADED2" = "yes" ]; then
                  touch "$ARM_OUT/.done"
                  echo "  arm $ARM: infra retry succeeded — graded result confirmed (.done written)" >&2
                else
                  echo "  arm $ARM: infra retry: harbor exit 0 but still no graded result" >&2
                  echo "$TASK/$ARM" >> "$NOT_RUN_LOG"
                fi
              else
                echo "  arm $ARM: infra retry: harbor exited $HARBOR_RETRY_EXIT — not marking done" >&2
                echo "$TASK/$ARM" >> "$NOT_RUN_LOG"
              fi
            else
              echo "$TASK/$ARM" >> "$NOT_RUN_LOG"
            fi
          else
            echo "  arm $ARM: harbor exit 0 but no graded trial result — not marking done" >&2
            echo "$TASK/$ARM" >> "$NOT_RUN_LOG"
          fi
        fi
      fi

      # Key scan: check harbor tee output before discarding it
      if grep -q "$OPENROUTER_API_KEY" "$HARBOR_OUT_TMP" 2>/dev/null; then
        echo "SECURITY: API key found in harbor output — stopping" >&2
        rm -f "$HARBOR_OUT_TMP"; exit 3
      fi
      rm -f "$HARBOR_OUT_TMP"
    fi

    # Consecutive Docker error counter — only for real Docker/env failures, not missing images
    if "$ARM_HAD_DOCKER_ERROR"; then
      ENV_ERRORS_CONSECUTIVE=$((ENV_ERRORS_CONSECUTIVE + 1))
      if [ "$ENV_ERRORS_CONSECUTIVE" -ge 2 ]; then
        echo "ERROR: 2 consecutive Docker/env start failures — Docker may be broken. Stopping." >&2
        for j in "${!TASKS[@]}"; do
          [[ $j -ge $i ]] && { NOT_RUN+=("${TASKS[$j]}"); echo "${TASKS[$j]}" >> "$NOT_RUN_LOG"; }
        done
        break 2
      fi
    elif ! "$ARM_HAD_ENV_ERROR"; then
      # Only reset consecutive counter on a fully clean (non-error) arm
      ENV_ERRORS_CONSECUTIVE=0
    fi

    # Per-arm cost and token counts
    SPEND_AFTER=$(real_spend_usd)
    ARM_COST=$(python3 -c "
a='$SPEND_AFTER'; b='$SPEND_NOW'
try:
    cost = float(a)-float(b) if a != 'error' and b != 'error' else -1
    print(f'{cost:.6f}' if cost >= 0 else 'unknown')
except Exception:
    print('unknown')
")
    echo "  arm $ARM done: spend now \$$SPEND_AFTER (this arm ≈ \$$ARM_COST)"
    if [[ "$ARM_COST" != "unknown" ]]; then
      python3 -c "
c = float('$ARM_COST')
if c > float('$PER_RUN_FLAG_USD'):
    print(f'  FLAG: arm cost \${c:.4f} > \$$PER_RUN_FLAG_USD — unusually expensive run')
" 2>/dev/null || true
    fi
    SPEND_NOW="$SPEND_AFTER"

    # Key scan — hard stop if key found in output
    matched=$(grep -rl "$OPENROUTER_API_KEY" "$ARM_OUT" 2>/dev/null || true)
    if [ -n "$matched" ]; then
      echo "SECURITY: API key found in output — redacting and stopping" >&2
      KEY_ESC=$(printf '%s\n' "$OPENROUTER_API_KEY" | sed 's/[&/\\]/\\&/g')
      while IFS= read -r f; do
        echo "  $f" >&2
        tmpf="$f.redact"
        sed "s/$KEY_ESC/[REDACTED]/g" "$f" > "$tmpf" && mv "$tmpf" "$f"
      done <<< "$matched"
      exit 3
    fi

    # Token counts
    task_tokens=$(python3 -c "
import json, glob
tin = 0; tout = 0
for f in glob.glob('$ARM_OUT/**/usage.json', recursive=True):
    try:
        d = json.load(open(f))
        tin  += d.get('input_tokens', 0) or 0
        tout += d.get('output_tokens', 0) or 0
    except Exception:
        pass
print(f'{tin} {tout}')
" 2>/dev/null || echo "0 0")
    task_input=$(echo "$task_tokens" | awk '{print $1}')
    task_output=$(echo "$task_tokens" | awk '{print $2}')
    TOTAL_INPUT_TOKENS=$((TOTAL_INPUT_TOKENS + task_input))
    TOTAL_OUTPUT_TOKENS=$((TOTAL_OUTPUT_TOKENS + task_output))
    echo "  tokens: in=$task_input out=$task_output (cumulative: in=$TOTAL_INPUT_TOKENS out=$TOTAL_OUTPUT_TOKENS)"
  done

  if "$BUDGET_EXCEEDED"; then
    for j in "${!TASKS[@]}"; do
      [[ $j -gt $i ]] && { NOT_RUN+=("${TASKS[$j]}"); echo "${TASKS[$j]}" >> "$NOT_RUN_LOG"; }
    done
    break
  fi
done

SPEND_FINAL=$(real_spend_usd)
echo ""
echo "=== TB 2.0 study run complete ==="
echo "Total input tokens:  $TOTAL_INPUT_TOKENS"
echo "Total output tokens: $TOTAL_OUTPUT_TOKENS"
echo "Real spend (key-info): \$$SPEND_FINAL (started at: \$$SPEND_BEFORE_RUN)"
echo "Not run: ${NOT_RUN[*]:-none}"
[ -s "$NOT_RUN_LOG" ] && echo "Not-run log: $NOT_RUN_LOG" && cat "$NOT_RUN_LOG"
[ -s "$ENV_NOT_READY_LOG" ] && echo "Image-not-cached (rerunnable after prefetch): $ENV_NOT_READY_LOG" && cat "$ENV_NOT_READY_LOG"
[ -s "$INTERRUPTED_LOG" ] && echo "Interrupted by Docker going away (rerunnable): $INTERRUPTED_LOG" && cat "$INTERRUPTED_LOG"

echo ""
echo "Final key scan of $OUT..."
all_matched=$(grep -rl "$OPENROUTER_API_KEY" "$OUT" 2>/dev/null || true)
if [ -n "$all_matched" ]; then
  echo "SECURITY WARNING: API key still in output — redacting:" >&2
  KEY_ESC=$(printf '%s\n' "$OPENROUTER_API_KEY" | sed 's/[&/\\]/\\&/g')
  while IFS= read -r f; do
    sed -i '' "s/$KEY_ESC/[REDACTED]/g" "$f"
    echo "  redacted: $f" >&2
  done <<< "$all_matched"
else
  echo "OK: API key not found in output."
fi
