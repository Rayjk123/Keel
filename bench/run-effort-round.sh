#!/usr/bin/env bash
# TB 2.1 effort-round — three effort settings (none / high / max), all 7 new features off.
# Each task runs three arms concurrently: none (no reasoning_effort), high, max.
# Based on run-tb20-parallel.sh from bench/study-prep; adapted for effort-round.
#
# Exit codes:
#   0 — all attempted tasks completed (or already done)
#   2 — cost limit reached
#   3 — API key found in output (security stop)
#   5 — Docker failure mid-run
#   7 — OpenRouter rate-limit errors detected (fall back to serial)
#
# Usage: RUN=<name> caffeinate bash bench/run-effort-round.sh [--dry-run] [--final-test]

set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$PATH"
# Allow tests to override the harbor executable without fighting PATH ordering
HARBOR_CMD="${HARBOR_CMD:-harbor}"
export PYTHONPATH="$PWD/bench"

DRY_RUN=false
FINAL_TEST=false
for arg in "$@"; do
  [[ "$arg" == "--dry-run" ]] && DRY_RUN=true
  [[ "$arg" == "--final-test" ]] && FINAL_TEST=true
done

COST_LIMIT_USD="${COST_LIMIT_USD:-20.00}"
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
# Unset env vars that could silently override the per-arm profiles
unset KEEL_EFFORT KEEL_CONTEXT_WINDOW KEEL_PROVIDER KEEL_FEATURES KEEL_MAX_STEPS KEEL_TIME_BUDGET_MS

MODEL="${MODELS:-openrouter/deepseek/deepseek-v4.1-flash-1214}"
RUN="${RUN:-effort-round}"
OUT="runs/tb21-effort-round/$RUN/terminal-bench-2.1"
NOT_RUN_LOG="runs/tb21-effort-round/$RUN/terminal-bench-2.1-not-run.txt"
ENV_NOT_READY_LOG="runs/tb21-effort-round/$RUN/terminal-bench-2.1-image-not-cached.txt"
INTERRUPTED_LOG="runs/tb21-effort-round/$RUN/terminal-bench-2.1-interrupted.txt"

PROFILE_NONE="profiles/deepseek-effort-none.json"
PROFILE_HIGH="profiles/deepseek-effort-high.json"
PROFILE_MAX="profiles/deepseek-effort-max.json"
for p in "$PROFILE_NONE" "$PROFILE_HIGH" "$PROFILE_MAX"; do
  [ -f "$p" ] || { echo "ERROR: profile $p not found" >&2; exit 1; }
done

TUNING_LIST="${TUNING_LIST:-bench/subsets/terminal-bench-2.0-tuning.txt}"
HELD_OUT_LIST="${HELD_OUT_LIST:-bench/subsets/terminal-bench-2.0-held-out.txt}"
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
  python3 -c "
start = float('$ROUND_START_SPEND')
current = float('$spend')
limit = float('$COST_LIMIT_USD')
round_spend = current - start
print(f'  round spend \${round_spend:.4f} (all-time \${current:.6f}, start \${start:.6f})')
import sys; sys.exit(0 if round_spend < limit else 1)" 2>/dev/null
}

TB21_TASK_CACHE="${TB21_TASK_CACHE:-$HOME/.cache/harbor/tasks/packages/terminal-bench}"
ROUND_START_SPEND="${ROUND_START_SPEND:-0}"

docker_image_for_task() {
  local task="$1"
  # Only use the TB 2.1 package cache; old-style (TB 2.0) entries are ignored.
  # Returns empty if no TB 2.1 task.toml is cached yet — treat that as not ready.
  # || true: find exits non-zero when path doesn't exist; don't let set -e fire.
  find "${TB21_TASK_CACHE}/${task}" -name "task.toml" \
    -exec grep -h "^docker_image" {} \; 2>/dev/null \
    | head -1 | sed "s/.*= *\"//;s/\".*//" || true
}

ensure_image() {
  local img="$1"
  if [ -z "$img" ]; then return 0; fi
  if docker image inspect "$img" >/dev/null 2>&1; then return 0; fi
  echo "  image $img not in local cache — skipping" >&2
  return 1
}

has_rate_limit_error() {
  local logfile="$1"
  grep -qiE "429|RateLimitError|Too Many Requests|rate.?limit|rate_limit" "$logfile" 2>/dev/null
}

# Run a single arm. Called in a background subshell.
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
  KEEL_PROFILE="$ARM_PROFILE" $HARBOR_CMD run \
    -d terminal-bench@2.1 \
    -a keel_agent:KeelAgent \
    -m "$MODEL" \
    -n 1 \
    -i "$TASK" \
    -o "$ARM_OUT" \
    --job-name "tb21-effort-$TASK-$ARM" 2>&1 | tee "$HARBOR_OUT_TMP" || HARBOR_EXIT=$?

  if grep -q "$OPENROUTER_API_KEY" "$HARBOR_OUT_TMP" 2>/dev/null; then
    echo "SECURITY: API key found in harbor output — stopping" >&2
    rm -f "$HARBOR_OUT_TMP"
    return 3
  fi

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

  GRADED=$(ARM_OUT="$ARM_OUT" TASK="$TASK" ARM="$ARM" python3 -c "
import json, glob, sys, os
arm_out = os.environ['ARM_OUT']
task = os.environ['TASK']
arm = os.environ['ARM']
pat = f'{arm_out}/tb21-effort-{task}-{arm}/*/result.json'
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
    echo "parallel" > "$ARM_OUT/.run_mode"
    touch "$ARM_OUT/.done"
    echo "  arm $ARM: graded (.done written, run_mode=parallel)"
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

  INFRA_FAIL=$(ARM_OUT="$ARM_OUT" TASK="$TASK" ARM="$ARM" python3 -c "
import json, glob, sys, os
arm_out = os.environ['ARM_OUT']
task = os.environ['TASK']
arm = os.environ['ARM']
job_dir = f'{arm_out}/tb21-effort-{task}-{arm}'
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
    OLD_JOB="$ARM_OUT/tb21-effort-$TASK-$ARM"
    if mv "$OLD_JOB" "${OLD_JOB}-infra-${INFRA_TS}" 2>/dev/null; then
      echo "  arm $ARM: Docker infra failure — renamed job dir, retrying once" >&2
      HARBOR_RETRY_TMP=$(mktemp)
      HARBOR_RETRY_EXIT=0
      KEEL_PROFILE="$ARM_PROFILE" $HARBOR_CMD run \
        -d terminal-bench@2.1 \
        -a keel_agent:KeelAgent \
        -m "$MODEL" \
        -n 1 \
        -i "$TASK" \
        -o "$ARM_OUT" \
        --job-name "tb21-effort-$TASK-$ARM" 2>&1 | tee "$HARBOR_RETRY_TMP" || HARBOR_RETRY_EXIT=$?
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
pat = f'{arm_out}/tb21-effort-{task}-{arm}/*/result.json'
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

export -f run_one_arm has_rate_limit_error ensure_image docker_image_for_task real_spend_usd check_limit
export PROFILE_NONE PROFILE_HIGH PROFILE_MAX TUNING_LIST HELD_OUT_LIST
export OUT NOT_RUN_LOG ENV_NOT_READY_LOG INTERRUPTED_LOG
export COST_LIMIT_USD PER_RUN_FLAG_USD MODEL BENCH_PYTHON
export KEEL_API_KEY KEEL_BASE_URL OPENROUTER_API_KEY
export TB21_TASK_CACHE ROUND_START_SPEND HARBOR_CMD

if "$DRY_RUN"; then
  echo "=== DRY RUN (effort-round) ==="
  echo "Model: $MODEL  Limit: \$$COST_LIMIT_USD  Tasks: $(wc -l < "$TUNING_LIST" | tr -d ' ')"
  echo "Profiles: none=$PROFILE_NONE  high=$PROFILE_HIGH  max=$PROFILE_MAX"
  echo "Output:   $OUT"
  echo "Held-out check:"
  VIOLATIONS=0
  while IFS= read -r task; do
    if grep -qx "$task" "$HELD_OUT_LIST" 2>/dev/null; then
      echo "  ERROR: $task is in held-out set!" >&2
      VIOLATIONS=$((VIOLATIONS+1))
    fi
  done < "$TUNING_LIST"
  if [ "$VIOLATIONS" -eq 0 ]; then
    echo "  OK: no tuning task overlaps held-out set"
  else
    echo "  $VIOLATIONS overlap(s) found — fix subsets before running" >&2
    exit 1
  fi
  exit 0
fi

echo "TB 2.1 effort-round PARALLEL: model=$MODEL"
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

# Relative cost limit: compare round spend (current minus starting usage) against the limit.
# The starting usage is saved on first start so restarts reuse the same baseline.
START_SPEND_FILE="$OUT/round-start-spend.txt"
if [ -f "$START_SPEND_FILE" ]; then
  ROUND_START_SPEND=$(cat "$START_SPEND_FILE")
  if ! [[ "$ROUND_START_SPEND" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
    echo "ERROR: $START_SPEND_FILE is unreadable or corrupt — cannot restart safely; stopping" >&2
    exit 2
  fi
  echo "Resuming — round start spend: \$$ROUND_START_SPEND (all-time key usage at first start)"
else
  ROUND_START_SPEND=$(real_spend_usd)
  if [[ "$ROUND_START_SPEND" == "error" ]]; then
    echo "ERROR: cannot read initial spend from key endpoint — stopping" >&2
    exit 2
  fi
  printf '%s\n' "$ROUND_START_SPEND" > "$START_SPEND_FILE"
  echo "Round start spend saved: \$$ROUND_START_SPEND (all-time key usage)"
fi
export ROUND_START_SPEND

GIT_COMMIT=$(git -C "$(dirname "$0")/.." rev-parse HEAD 2>/dev/null || echo "unknown")
echo "Keel commit: $GIT_COMMIT"
echo "{\"keel_commit\":\"$GIT_COMMIT\",\"model\":\"$MODEL\",\"run_mode\":\"parallel\",\"started_at\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}" \
  > "$OUT/run-metadata.json"

TASKS=()
while IFS= read -r line; do TASKS+=("$line"); done < "$TUNING_LIST"
echo "Tasks to run: ${#TASKS[@]}"

FIRST_TRIPLET=true

for i in "${!TASKS[@]}"; do
  TASK="${TASKS[$i]}"
  check_held_out "$TASK"

  if [ -f "$OUT/$TASK/none/.done" ] && [ -f "$OUT/$TASK/high/.done" ] && [ -f "$OUT/$TASK/max/.done" ]; then
    echo "[$((i+1))/${#TASKS[@]}] Task: $TASK — all done, skipping"
    continue
  fi

  if [ -f "$PAUSE_FILE" ]; then
    echo "PAUSED at $TASK (pause file: $PAUSE_FILE)" >&2
    exit 0
  fi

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

  # Disk guard: require 20 GiB free
  FREE_GIB=$(df -g /System/Volumes/Data 2>/dev/null | awk 'NR==2{print $4}')
  if [ -n "$FREE_GIB" ] && [ "$FREE_GIB" -lt 20 ]; then
    echo "  DISK GUARD: only ${FREE_GIB} GiB free (need 20) — pausing" >&2
    touch "$PAUSE_FILE"
    exit 0
  fi

  TASK_IMG=$(docker_image_for_task "$TASK")
  if [ -z "$TASK_IMG" ]; then
    echo "  no TB 2.1 package entry for $TASK — not ready, skipping" >&2
    for ARM in none high max; do
      [ -f "$OUT/$TASK/$ARM/.done" ] || echo "$TASK/$ARM" >> "$ENV_NOT_READY_LOG"
    done
    continue
  fi
  if ! ensure_image "$TASK_IMG"; then
    echo "  image $TASK_IMG not in local Docker cache for $TASK — marking all 3 arms image-not-cached" >&2
    for ARM in none high max; do
      [ -f "$OUT/$TASK/$ARM/.done" ] || echo "$TASK/$ARM" >> "$ENV_NOT_READY_LOG"
    done
    continue
  fi

  if ! docker info >/dev/null 2>&1; then
    echo "ERROR: Docker not responding before $TASK — stopping round." >&2
    echo "$TASK" >> "$INTERRUPTED_LOG"
    for j in "${!TASKS[@]}"; do
      [[ $j -gt $i ]] && echo "${TASKS[$j]}" >> "$NOT_RUN_LOG"
    done
    exit 5
  fi

  mkdir -p "$OUT/$TASK"
  NONE_STATUS=0; HIGH_STATUS=0; MAX_STATUS=0

  run_one_arm "$TASK" "none" "$PROFILE_NONE" > "$OUT/$TASK/arm-none.log" 2>&1 &
  NONE_PID=$!
  run_one_arm "$TASK" "high" "$PROFILE_HIGH" > "$OUT/$TASK/arm-high.log" 2>&1 &
  HIGH_PID=$!
  run_one_arm "$TASK" "max"  "$PROFILE_MAX"  > "$OUT/$TASK/arm-max.log"  2>&1 &
  MAX_PID=$!

  wait "$NONE_PID" || NONE_STATUS=$?
  wait "$HIGH_PID" || HIGH_STATUS=$?
  wait "$MAX_PID"  || MAX_STATUS=$?

  for ARM in none high max; do
    if [ -s "$OUT/$TASK/arm-$ARM.log" ]; then
      echo "  --- arm $ARM ---"
      cat "$OUT/$TASK/arm-$ARM.log"
    fi
  done

  if [[ $NONE_STATUS -eq 3 || $HIGH_STATUS -eq 3 || $MAX_STATUS -eq 3 ]]; then
    echo "SECURITY STOP — API key found in output" >&2
    exit 3
  fi

  if [[ $NONE_STATUS -eq 5 || $HIGH_STATUS -eq 5 || $MAX_STATUS -eq 5 ]]; then
    echo "DOCKER FAILURE mid-task $TASK — stopping round" >&2
    for j in "${!TASKS[@]}"; do
      [[ $j -gt $i ]] && echo "${TASKS[$j]}" >> "$NOT_RUN_LOG"
    done
    exit 5
  fi

  if [[ $NONE_STATUS -eq 7 || $HIGH_STATUS -eq 7 || $MAX_STATUS -eq 7 ]]; then
    echo "RATE_LIMIT: detected in $TASK — stopping for serial fallback" >&2
    exit 7
  fi

  RATE_LIMIT_FOUND=false
  for ARM in none high max; do
    if has_rate_limit_error "$OUT/$TASK/arm-$ARM.log"; then
      RATE_LIMIT_FOUND=true; break
    fi
  done
  if "$RATE_LIMIT_FOUND"; then
    echo "RATE_LIMIT: detected in $TASK logs — stopping for serial fallback" >&2
    exit 7
  fi

  if "$FIRST_TRIPLET"; then
    FIRST_TRIPLET=false
    FULLY=0; DISAGREE=0
    for d in "$OUT"/*/; do
      t=$(basename "$d")
      [[ -f "$d/none/.done" && -f "$d/high/.done" && -f "$d/max/.done" ]] || continue
      FULLY=$((FULLY+1))
      rnone=$(find "$d/none" -name "reward.txt" 2>/dev/null | head -1)
      rhigh=$(find "$d/high" -name "reward.txt" 2>/dev/null | head -1)
      rmax=$(find "$d/max"  -name "reward.txt" 2>/dev/null | head -1)
      vnone=$([ -n "$rnone" ] && cat "$rnone" | tr -d ' \n' || echo "?")
      vhigh=$([ -n "$rhigh" ] && cat "$rhigh" | tr -d ' \n' || echo "?")
      vmax=$([ -n "$rmax"  ] && cat "$rmax"  | tr -d ' \n' || echo "?")
      [[ "$vnone" != "$vhigh" || "$vnone" != "$vmax" ]] && DISAGREE=$((DISAGREE+1))
    done
    echo "FIRST_PARALLEL_TRIPLET_DONE: fully_graded=$FULLY disagree=$DISAGREE task=$TASK"
    echo "{\"task\":\"$TASK\",\"fully_graded\":$FULLY,\"disagree\":$DISAGREE,\"at\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}" \
      > "$OUT/../first-parallel-triplet.json"
  fi

  SPEND_AFTER=$(real_spend_usd)
  echo "  Task $TASK done: spend now \$$SPEND_AFTER"
done

SPEND_FINAL=$(real_spend_usd)
ROUND_SPEND_FINAL=$(python3 -c "print(f'{float(\"$SPEND_FINAL\") - float(\"$ROUND_START_SPEND\"):.6f}')" 2>/dev/null || echo "unknown")
echo ""
echo "=== TB 2.1 effort-round parallel run complete ==="
echo "Real spend this round: \$$ROUND_SPEND_FINAL (all-time: \$$SPEND_FINAL, started at: \$$ROUND_START_SPEND)"
[ -s "$NOT_RUN_LOG" ]       && echo "Not-run log:"       && cat "$NOT_RUN_LOG"
[ -s "$ENV_NOT_READY_LOG" ] && echo "Image-not-cached:"  && cat "$ENV_NOT_READY_LOG"
[ -s "$INTERRUPTED_LOG" ]   && echo "Interrupted:"       && cat "$INTERRUPTED_LOG"

# Count graded vs expected; exit non-zero if any are missing
TOTAL_EXPECTED=$(( ${#TASKS[@]} * 3 ))
TOTAL_GRADED=0
for TASK in "${TASKS[@]}"; do
  for ARM in none high max; do
    [ -f "$OUT/$TASK/$ARM/.done" ] && TOTAL_GRADED=$((TOTAL_GRADED+1))
  done
done
MISSING_RUNS=$(( TOTAL_EXPECTED - TOTAL_GRADED ))
echo "Graded runs: $TOTAL_GRADED / $TOTAL_EXPECTED"
if [ "$MISSING_RUNS" -gt 0 ]; then echo "WARNING: $MISSING_RUNS run(s) not graded" >&2; fi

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

if [ "$MISSING_RUNS" -gt 0 ]; then exit 1; fi
