#!/usr/bin/env bash
# TB 2.0 study — PARALLEL ARM VERSION.
# Runs all 3 arms (B, bare, C) of each task concurrently instead of sequentially.
# All other settings identical to run-tb20-study.sh (same commit, model, limits).
#
# Exit codes:
#   0 — all attempted tasks completed (or already done)
#   2 — cost limit reached
#   3 — API key found in output (security stop)
#   5 — Docker failure mid-run
#   7 — OpenRouter rate-limit errors detected (fall back to serial)
#
# Run mode is recorded per arm in $ARM_OUT/.run_mode ("parallel" or "serial").
#
# Usage: RUN=<name> caffeinate bash bench/run-tb20-parallel.sh [--dry-run] [--final-test]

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
PER_RUN_FLAG_USD="${PER_RUN_FLAG_USD:-1.00}"
KEY_FILE="${OPENROUTER_KEY_FILE:-$HOME/.openrouter-1.env}"
BENCH_PYTHON="${BENCH_PYTHON:-}"
if [ -z "$BENCH_PYTHON" ]; then
  if [ -x bench/.venv/bin/python ]; then BENCH_PYTHON=bench/.venv/bin/python; else BENCH_PYTHON=python3; fi
fi

[ -f "$KEY_FILE" ] || { echo "ERROR: key file $KEY_FILE not found" >&2; exit 1; }
# shellcheck disable=SC1090
source "$KEY_FILE"
[ -n "${OPENROUTER_API_KEY:-}" ] || { echo "ERROR: OPENROUTER_API_KEY not set in $KEY_FILE" >&2; exit 1; }
export KEEL_API_KEY="$OPENROUTER_API_KEY"
export KEEL_BASE_URL="https://openrouter.ai/api/v1"

MODEL="${MODELS:-openrouter/deepseek/deepseek-v4.1-flash-1214}"
RUN="${RUN:-${MODEL//\//-}}"
OUT="runs/tb20-study/$RUN/terminal-bench-2.0"
NOT_RUN_LOG="runs/tb20-study/$RUN/terminal-bench-2.0-not-run.txt"
ENV_NOT_READY_LOG="runs/tb20-study/$RUN/terminal-bench-2.0-image-not-cached.txt"
INTERRUPTED_LOG="runs/tb20-study/$RUN/terminal-bench-2.0-interrupted.txt"

PROFILE_B="profiles/deepseek-openrouter.json"
PROFILE_BARE="profiles/deepseek-bare.json"
PROFILE_C="profiles/deepseek-no-context-management.json"
for p in "$PROFILE_B" "$PROFILE_BARE" "$PROFILE_C"; do
  [ -f "$p" ] || { echo "ERROR: profile $p not found" >&2; exit 1; }
done

TUNING_LIST="bench/subsets/terminal-bench-2.0-tuning.txt"
HELD_OUT_LIST="bench/subsets/terminal-bench-2.0-held-out.txt"
[ -f "$TUNING_LIST" ] || { echo "ERROR: $TUNING_LIST not found" >&2; exit 1; }
[ -f "$HELD_OUT_LIST" ] || { echo "ERROR: $HELD_OUT_LIST not found" >&2; exit 1; }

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

check_limit() {
  local spend="$1"
  if [[ "$spend" == "error" ]]; then
    echo "ERROR: key-info endpoint unreachable after 3 retries; stopping to avoid runaway spend" >&2
    return 1
  fi
  python3 -c "exit(0 if float('$spend') < float('$COST_LIMIT_USD') else 1)" 2>/dev/null
}

docker_image_for_task() {
  local task="$1"
  find ~/.cache/harbor/tasks -name "task.toml" -path "*/$task/task.toml" \
    -exec grep -h "docker_image" {} \; 2>/dev/null \
    | head -1 | sed "s/.*= *\"//;s/\".*//"
}

ensure_image() {
  local img="$1"
  if [ -z "$img" ]; then return 0; fi
  if docker image inspect "$img" >/dev/null 2>&1; then return 0; fi
  echo "  image $img not in local cache — skipping" >&2
  return 1
}

# Check output for signs of OpenRouter rate limiting
has_rate_limit_error() {
  local logfile="$1"
  grep -qiE "429|RateLimitError|Too Many Requests|rate.?limit|rate_limit" "$logfile" 2>/dev/null
}

# Run a single arm. Called in a background subshell; writes logs to stdout/stderr.
# Writes $ARM_OUT/.run_mode = "parallel" to record execution mode.
# Returns: 0=graded, 1=not_run, 5=docker_failure, 7=rate_limit_error
run_one_arm() {
  local TASK="$1" ARM="$2" ARM_PROFILE="$3"
  local ARM_OUT="$OUT/$TASK/$ARM"
  mkdir -p "$ARM_OUT"

  if [ -f "$ARM_OUT/.done" ]; then
    echo "  arm $ARM: already done — skipping"
    return 0
  fi

  echo "  arm $ARM: starting (profile: $ARM_PROFILE)"
  HARBOR_OUT_TMP=$(mktemp)
  HARBOR_EXIT=0
  KEEL_PROFILE="$ARM_PROFILE" harbor run \
    -d terminal-bench@2.0 \
    -a keel_agent:KeelAgent \
    -m "$MODEL" \
    -n 1 \
    -i "$TASK" \
    -o "$ARM_OUT" \
    --job-name "tb20-$TASK-$ARM" 2>&1 | tee "$HARBOR_OUT_TMP" || HARBOR_EXIT=$?

  # Key scan on harbor output immediately
  if grep -q "$OPENROUTER_API_KEY" "$HARBOR_OUT_TMP" 2>/dev/null; then
    echo "SECURITY: API key found in harbor output — stopping" >&2
    rm -f "$HARBOR_OUT_TMP"
    return 3
  fi

  # Check for rate limit errors in harbor output
  if has_rate_limit_error "$HARBOR_OUT_TMP"; then
    echo "  arm $ARM: rate-limit error detected" >&2
    rm -f "$HARBOR_OUT_TMP"
    return 7
  fi

  if [ "$HARBOR_EXIT" -ne 0 ]; then
    if ! docker info >/dev/null 2>&1; then
      echo "  arm $ARM: Docker went away mid-run" >&2
      echo "$TASK/$ARM" >> "$INTERRUPTED_LOG"
      rm -f "$HARBOR_OUT_TMP"
      return 5
    elif grep -q "EnvironmentStartTimeoutError\|EnvironmentStartError\|Could not resolve container" "$HARBOR_OUT_TMP" 2>/dev/null; then
      echo "  arm $ARM: environment failed to start" >&2
      echo "$TASK/$ARM" >> "$ENV_NOT_READY_LOG"
      rm -f "$HARBOR_OUT_TMP"
      return 1
    else
      echo "  arm $ARM: harbor exited $HARBOR_EXIT — not_run" >&2
      echo "$TASK/$ARM" >> "$NOT_RUN_LOG"
      rm -f "$HARBOR_OUT_TMP"
      return 1
    fi
  fi

  rm -f "$HARBOR_OUT_TMP"

  # Check for graded result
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
    # Record run mode alongside .done
    echo "parallel" > "$ARM_OUT/.run_mode"
    touch "$ARM_OUT/.done"
    echo "  arm $ARM: graded (.done written, run_mode=parallel)"
    # Key scan on output dir
    local matched
    matched=$(grep -rl "$OPENROUTER_API_KEY" "$ARM_OUT" 2>/dev/null || true)
    if [ -n "$matched" ]; then
      echo "SECURITY: API key found in arm output — stopping" >&2
      KEY_ESC=$(printf '%s\n' "$OPENROUTER_API_KEY" | sed 's/[&/\\]/\\&/g')
      while IFS= read -r f; do
        tmpf="$f.redact"
        sed "s/$KEY_ESC/[REDACTED]/g" "$f" > "$tmpf" && mv "$tmpf" "$f"
      done <<< "$matched"
      return 3
    fi
    return 0
  fi

  # Check for Docker infra failure (daemon died during verifier)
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
    if mv "$OLD_JOB" "${OLD_JOB}-infra-${INFRA_TS}" 2>/dev/null; then
      echo "  arm $ARM: Docker infra failure — renamed job dir, retrying once" >&2
      HARBOR_RETRY_TMP=$(mktemp)
      HARBOR_RETRY_EXIT=0
      KEEL_PROFILE="$ARM_PROFILE" harbor run \
        -d terminal-bench@2.0 \
        -a keel_agent:KeelAgent \
        -m "$MODEL" \
        -n 1 \
        -i "$TASK" \
        -o "$ARM_OUT" \
        --job-name "tb20-$TASK-$ARM" 2>&1 | tee "$HARBOR_RETRY_TMP" || HARBOR_RETRY_EXIT=$?
      if grep -q "$OPENROUTER_API_KEY" "$HARBOR_RETRY_TMP" 2>/dev/null; then
        echo "SECURITY: API key in retry output" >&2; rm -f "$HARBOR_RETRY_TMP"; return 3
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
          echo "parallel" > "$ARM_OUT/.run_mode"
          touch "$ARM_OUT/.done"
          echo "  arm $ARM: infra retry succeeded — graded"
          return 0
        fi
      fi
      echo "  arm $ARM: infra retry failed — not_run" >&2
      echo "$TASK/$ARM" >> "$NOT_RUN_LOG"
      return 1
    fi
  fi

  echo "  arm $ARM: harbor exit 0 but no graded trial — not_run" >&2
  echo "$TASK/$ARM" >> "$NOT_RUN_LOG"
  return 1
}

# Export for subshells
export -f run_one_arm has_rate_limit_error ensure_image docker_image_for_task real_spend_usd check_limit
export PROFILE_B PROFILE_BARE PROFILE_C TUNING_LIST HELD_OUT_LIST
export OUT NOT_RUN_LOG ENV_NOT_READY_LOG INTERRUPTED_LOG
export COST_LIMIT_USD PER_RUN_FLAG_USD MODEL BENCH_PYTHON
export KEEL_API_KEY KEEL_BASE_URL OPENROUTER_API_KEY

if "$DRY_RUN"; then
  echo "=== DRY RUN (parallel script) ==="
  echo "Model: $MODEL  Limit: \$$COST_LIMIT_USD  Tasks: $(wc -l < "$TUNING_LIST" | tr -d ' ')"
  exit 0
fi

echo "TB 2.0 study PARALLEL: model=$MODEL"
echo "Output: $OUT"
echo "Cost limit: \$$COST_LIMIT_USD"
echo ""

mkdir -p "$OUT"
mkdir -p "$(dirname "$NOT_RUN_LOG")"
: > "$NOT_RUN_LOG"
: > "$ENV_NOT_READY_LOG"
: > "$INTERRUPTED_LOG"
echo $$ > "$OUT/run.pid"
PAUSE_FILE="$OUT/pause"

GIT_COMMIT=$(git -C "$(dirname "$0")/.." rev-parse HEAD 2>/dev/null || echo "unknown")
echo "Keel commit: $GIT_COMMIT"
echo "{\"keel_commit\":\"$GIT_COMMIT\",\"model\":\"$MODEL\",\"run_mode\":\"parallel\",\"started_at\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}" \
  > "$OUT/run-metadata-parallel.json"

TASKS=()
while IFS= read -r line; do TASKS+=("$line"); done < "$TUNING_LIST"
echo "Tasks to run: ${#TASKS[@]}"

SPEND_BEFORE_RUN=$(real_spend_usd)
echo "Spend at start: \$$SPEND_BEFORE_RUN"

FIRST_TRIPLET=true
DOCKER_DIED=false

for i in "${!TASKS[@]}"; do
  TASK="${TASKS[$i]}"
  check_held_out "$TASK"

  # Skip if all 3 arms already done
  if [ -f "$OUT/$TASK/B/.done" ] && [ -f "$OUT/$TASK/bare/.done" ] && [ -f "$OUT/$TASK/C/.done" ]; then
    echo "[$((i+1))/${#TASKS[@]}] Task: $TASK — all done, skipping"
    continue
  fi

  # Pause check
  if [ -f "$PAUSE_FILE" ]; then
    echo "PAUSED at $TASK (pause file: $PAUSE_FILE)" >&2
    exit 0
  fi

  # Spend check (once per task, before all 3 arms)
  SPEND_NOW=$(real_spend_usd)
  echo ""
  echo "[$((i+1))/${#TASKS[@]}] Task: $TASK | Spend: \$$SPEND_NOW"
  if ! check_limit "$SPEND_NOW"; then
    echo "COST LIMIT REACHED (\$$SPEND_NOW >= \$$COST_LIMIT_USD), stopping." >&2
    for j in "${!TASKS[@]}"; do
      [[ $j -ge $i ]] && echo "${TASKS[$j]}" >> "$NOT_RUN_LOG"
    done
    exit 2
  fi

  # Disk guard (once per task)
  FREE_GIB=$(df -g /System/Volumes/Data 2>/dev/null | awk 'NR==2{print $4}')
  if [ -n "$FREE_GIB" ] && [ "$FREE_GIB" -lt 8 ]; then
    echo "  DISK GUARD: only ${FREE_GIB} GiB free — pausing" >&2
    touch "$PAUSE_FILE"
    exit 0
  fi

  # Image check (once per task)
  TASK_IMG=$(docker_image_for_task "$TASK")
  IMAGE_READY=true
  if [ -n "$TASK_IMG" ]; then
    if ! ensure_image "$TASK_IMG"; then
      IMAGE_READY=false
      echo "  image not cached for $TASK — marking all 3 arms image-not-cached" >&2
      for ARM in B bare C; do
        [ -f "$OUT/$TASK/$ARM/.done" ] || echo "$TASK/$ARM" >> "$ENV_NOT_READY_LOG"
      done
      continue
    fi
  fi

  # Docker health check (once per task)
  if ! docker info >/dev/null 2>&1; then
    echo "ERROR: Docker not responding before $TASK — stopping round." >&2
    echo "$TASK" >> "$INTERRUPTED_LOG"
    for j in "${!TASKS[@]}"; do
      [[ $j -gt $i ]] && echo "${TASKS[$j]}" >> "$NOT_RUN_LOG"
    done
    exit 5
  fi

  # --- Launch 3 arms in parallel ---
  mkdir -p "$OUT/$TASK"
  B_STATUS=0; BARE_STATUS=0; C_STATUS=0

  run_one_arm "$TASK" "B"    "$PROFILE_B"    > "$OUT/$TASK/arm-B.log" 2>&1 &
  B_PID=$!
  run_one_arm "$TASK" "bare" "$PROFILE_BARE" > "$OUT/$TASK/arm-bare.log" 2>&1 &
  BARE_PID=$!
  run_one_arm "$TASK" "C"    "$PROFILE_C"    > "$OUT/$TASK/arm-C.log" 2>&1 &
  C_PID=$!

  wait "$B_PID"    || B_STATUS=$?
  wait "$BARE_PID" || BARE_STATUS=$?
  wait "$C_PID"    || C_STATUS=$?

  # Print arm logs inline
  for ARM in B bare C; do
    if [ -s "$OUT/$TASK/arm-$ARM.log" ]; then
      echo "  --- arm $ARM ---"
      cat "$OUT/$TASK/arm-$ARM.log"
    fi
  done

  # Security stop (exit code 3 from any arm)
  if [[ $B_STATUS -eq 3 || $BARE_STATUS -eq 3 || $C_STATUS -eq 3 ]]; then
    echo "SECURITY STOP — API key found in output" >&2
    exit 3
  fi

  # Docker failure (exit code 5)
  if [[ $B_STATUS -eq 5 || $BARE_STATUS -eq 5 || $C_STATUS -eq 5 ]]; then
    echo "DOCKER FAILURE mid-task $TASK — stopping round" >&2
    for j in "${!TASKS[@]}"; do
      [[ $j -gt $i ]] && echo "${TASKS[$j]}" >> "$NOT_RUN_LOG"
    done
    exit 5
  fi

  # Rate limit detection (exit code 7 from any arm)
  if [[ $B_STATUS -eq 7 || $BARE_STATUS -eq 7 || $C_STATUS -eq 7 ]]; then
    echo "RATE_LIMIT: detected in $TASK — stopping for serial fallback" >&2
    exit 7
  fi

  # Also scan arm logs for rate-limit markers (belt-and-suspenders)
  RATE_LIMIT_FOUND=false
  for ARM in B bare C; do
    if has_rate_limit_error "$OUT/$TASK/arm-$ARM.log"; then
      RATE_LIMIT_FOUND=true; break
    fi
  done
  if "$RATE_LIMIT_FOUND"; then
    echo "RATE_LIMIT: detected in $TASK logs — stopping for serial fallback" >&2
    exit 7
  fi

  # --- First-triplet report ---
  if "$FIRST_TRIPLET"; then
    FIRST_TRIPLET=false
    FULLY=0; DISAGREE=0
    for d in "$OUT"/*/; do
      t=$(basename "$d")
      [[ -f "$d/B/.done" && -f "$d/bare/.done" && -f "$d/C/.done" ]] || continue
      FULLY=$((FULLY+1))
      rB=$(find "$d/B" -name "reward.txt" 2>/dev/null | head -1)
      rbare=$(find "$d/bare" -name "reward.txt" 2>/dev/null | head -1)
      rC=$(find "$d/C" -name "reward.txt" 2>/dev/null | head -1)
      vB=$([ -n "$rB" ] && cat "$rB" | tr -d ' \n' || echo "?")
      vbare=$([ -n "$rbare" ] && cat "$rbare" | tr -d ' \n' || echo "?")
      vC=$([ -n "$rC" ] && cat "$rC" | tr -d ' \n' || echo "?")
      [[ "$vB" != "$vbare" || "$vB" != "$vC" ]] && DISAGREE=$((DISAGREE+1))
    done
    echo "FIRST_PARALLEL_TRIPLET_DONE: fully_graded=$FULLY disagree=$DISAGREE task=$TASK"
    # Write a marker so external check can detect this
    echo "{\"task\":\"$TASK\",\"fully_graded\":$FULLY,\"disagree\":$DISAGREE,\"at\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}" \
      > "$OUT/../first-parallel-triplet.json"
  fi

  SPEND_AFTER=$(real_spend_usd)
  echo "  Task $TASK done: spend now \$$SPEND_AFTER"
done

SPEND_FINAL=$(real_spend_usd)
echo ""
echo "=== TB 2.0 parallel study run complete ==="
echo "Real spend: \$$SPEND_FINAL (started at: \$$SPEND_BEFORE_RUN)"
[ -s "$NOT_RUN_LOG" ] && echo "Not-run log:" && cat "$NOT_RUN_LOG"
[ -s "$ENV_NOT_READY_LOG" ] && echo "Image-not-cached:" && cat "$ENV_NOT_READY_LOG"
[ -s "$INTERRUPTED_LOG" ] && echo "Interrupted:" && cat "$INTERRUPTED_LOG"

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
