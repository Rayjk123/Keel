#!/usr/bin/env bash
# Calibration run: DeepSeek V4.1 Flash on the 10 seen TB 2.0 tasks via OpenRouter (key 2).
#
# Budget stop: reads REAL spend from the OpenRouter key-info endpoint before each task.
# Stops with exit code 2 if spend >= COST_LIMIT_USD. Records tasks that could not run as
# "not_run" so they are never counted as failures.
#
# Usage:
#   MODELS=openrouter/deepseek/deepseek-v4.1-flash-1214 \
#   KEEL_FEATURES=... \
#   bash bench/run-deepseek-calibration.sh [--dry-run]
#
# Options:
#   --dry-run  Exercises the budget-stop and key-scan paths with fake data, no Harbor.
#   COST_LIMIT_USD  Default 1.00. Stop before any task that would take spend over this.
#   OPENROUTER_KEY_FILE  Default ~/.openrouter-2.env.
#   TASK_ORDER_SEED  Default 42. Controls arm-order rotation per task.

set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$PATH"
export PYTHONPATH="$PWD/bench"

DRY_RUN=false
for arg in "$@"; do
  [[ "$arg" == "--dry-run" ]] && DRY_RUN=true
done

COST_LIMIT_USD="${COST_LIMIT_USD:-1.00}"
KEY_FILE="${OPENROUTER_KEY_FILE:-$HOME/.openrouter-2.env}"
TASK_ORDER_SEED="${TASK_ORDER_SEED:-42}"
BENCH_PYTHON="${BENCH_PYTHON:-}"
if [ -z "$BENCH_PYTHON" ]; then
  if [ -x bench/.venv/bin/python ]; then BENCH_PYTHON=bench/.venv/bin/python; else BENCH_PYTHON=python3; fi
fi

# Load key 2 — never echo the key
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
export KEEL_PROFILE="${PROFILE:-profiles/deepseek-openrouter.json}"
KEEL_FEATURES="${KEEL_FEATURES:-}"
export KEEL_FEATURES

# -- Real spend from the OpenRouter key-info endpoint --
# Returns "USD_USED" or "error" so the caller can decide.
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

# Check a spend figure against the limit (returns non-zero if over limit).
# Fails CLOSED: on error after retries, stops the run and marks remaining tasks not_run.
check_limit() {
  local spend="$1"
  if [[ "$spend" == "error" ]]; then
    echo "ERROR: key-info endpoint unreachable after 3 retries; stopping to avoid runaway spend" >&2
    return 1
  fi
  python3 -c "exit(0 if float('$spend') < float('$COST_LIMIT_USD') else 1)" 2>/dev/null
}

# -- Arm order rotation with fixed seed --
# Generates a permutation of [B, C, L] for each task index.
arm_order_for_task() {
  local task_idx="$1"
  python3 -c "
import random
rng = random.Random($TASK_ORDER_SEED)
arms = ['B','C','L']
# generate enough permutations (cycle through 6 unique ones)
perms = []
while len(perms) < 60:
    p = arms[:]
    rng.shuffle(p)
    perms.append(tuple(p))
print(' '.join(perms[$task_idx]))
"
}

if "$DRY_RUN"; then
  echo "=== DRY RUN: testing budget-stop and key-scan paths ==="
  echo ""
  echo "1. Budget stop test (fake spend = \$0.99, limit = \$0.50):"
  export OPENROUTER_API_KEY="sk-or-dryrun-fake-key-for-testing-only"
  ORIG_LIMIT="$COST_LIMIT_USD"; COST_LIMIT_USD="0.50"
  if check_limit "0.99" 2>/dev/null; then
    echo "  FAIL: should have stopped at \$0.99 >= \$0.50"
  else
    echo "  PASS: correctly stopped at \$0.99 >= limit \$0.50"
  fi
  COST_LIMIT_USD="$ORIG_LIMIT"

  echo ""
  echo "1b. Fail-closed test (endpoint error after retries):"
  if check_limit "error" 2>/tmp/check_limit_err.txt; then
    echo "  FAIL: should have stopped on endpoint error"
  else
    echo "  PASS: stopped on error ($(cat /tmp/check_limit_err.txt | head -1))"
  fi

  echo ""
  echo "2. Key-scan test (fake output file containing key):"
  TMPDIR_TEST=$(mktemp -d)
  echo "some output containing sk-or-dryrun-fake-key-for-testing-only here" > "$TMPDIR_TEST/keel.txt"
  found=$(grep -rl "$OPENROUTER_API_KEY" "$TMPDIR_TEST" 2>/dev/null || true)
  if [ -n "$found" ]; then
    echo "  PASS: key found in $found — redacting and hard stopping (dry run, skipping redact)"
    rm -rf "$TMPDIR_TEST"
  else
    echo "  FAIL: should have found key in test file"
  fi

  echo ""
  echo "3. Arm rotation for first 3 tasks (seed=$TASK_ORDER_SEED):"
  for i in 0 1 2; do
    echo "  task $i: $(arm_order_for_task $i)"
  done

  echo ""
  echo "Dry run complete."
  exit 0
fi

HARNESS="$("$BENCH_PYTHON" bench/features.py harness "$KEEL_FEATURES")" || exit 1
TRIAL="${TRIAL:-$("$BENCH_PYTHON" bench/features.py trial "$KEEL_FEATURES")}" || exit 1
export HARNESS TRIAL

MODEL="${MODELS:-openrouter/deepseek/deepseek-v4.1-flash-1214}"
RUN="${RUN:-${MODEL//\//-}}"
OUT="runs/$TRIAL/$RUN/terminal-bench-2.0"
NOT_RUN_LOG="runs/$TRIAL/$RUN/terminal-bench-2.0-not-run.txt"
WORKERS=1  # serial: OpenRouter has rate limits and tasks run sequentially anyway

echo "DeepSeek calibration: model=$MODEL harness=$HARNESS trial=$TRIAL"
echo "Output: $OUT"
echo "Cost limit: \$$COST_LIMIT_USD (key 2, file: $KEY_FILE)"
echo "Task arm-order seed: $TASK_ORDER_SEED"
echo ""

mkdir -p "$(dirname "$NOT_RUN_LOG")"
: > "$NOT_RUN_LOG"

TASKS=(fix-git prove-plus-comm cobol-modernization overfull-hbox crack-7z-hash \
       raman-fitting openssl-selfsigned-cert nginx-request-logging vulnerable-secret extract-elf)

# Read baseline spend before any task runs
SPEND_BEFORE_RUN=$(real_spend_usd)
echo "Spend at start: \$$SPEND_BEFORE_RUN"

NOT_RUN=()
TOTAL_INPUT_TOKENS=0
TOTAL_OUTPUT_TOKENS=0

for i in "${!TASKS[@]}"; do
  TASK="${TASKS[$i]}"

  # Read real current spend before each task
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

  # Determine arm order for this task
  TASK_ARMS=$(arm_order_for_task "$i")
  echo "  Arm order: $TASK_ARMS"

  BUDGET_EXCEEDED=false
  for ARM in $TASK_ARMS; do
    # Check limit before each arm (not just before each task)
    if ! check_limit "$SPEND_NOW"; then
      echo "COST LIMIT REACHED mid-task (\$$SPEND_NOW >= \$$COST_LIMIT_USD), stopping remaining arms." >&2
      BUDGET_EXCEEDED=true; break
    fi
    case "$ARM" in
      B) ARM_FEATURES="${KEEL_FEATURES}" ;;
      C) ARM_FEATURES="${KEEL_FEATURES:+$KEEL_FEATURES }-completion_verification" ;;
      L) ARM_FEATURES="${KEEL_FEATURES:+$KEEL_FEATURES }-loop_detection -progress_detection" ;;
    esac

    ARM_OUT="$OUT/$TASK/$ARM"
    mkdir -p "$ARM_OUT"

    echo "  Running arm $ARM (features: '${ARM_FEATURES:-default}')"
    KEEL_FEATURES="$ARM_FEATURES" harbor run \
      -d terminal-bench@2.0 \
      -a keel_agent:KeelAgent \
      -m "$MODEL" \
      -n "$WORKERS" \
      -i "$TASK" \
      -o "$ARM_OUT" \
      --job-name "$RUN-$TASK-$ARM" 2>&1 || {
      EXIT_CODE=$?
      echo "  arm $ARM: harbor exited $EXIT_CODE — marking task $TASK/$ARM as not_run" >&2
      echo "$TASK/$ARM" >> "$NOT_RUN_LOG"
    }

    # Read real spend after arm completes; log per-arm cost
    SPEND_AFTER=$(real_spend_usd)
    ARM_COST=$(python3 -c "
a = '$SPEND_AFTER'; b = '$SPEND_NOW'
try:
    print(f'{float(a)-float(b):.6f}' if a != 'error' and b != 'error' else 'unknown')
except Exception:
    print('unknown')
")
    echo "  arm $ARM done: spend now \$$SPEND_AFTER (this arm ≈ \$$ARM_COST)"
    SPEND_NOW="$SPEND_AFTER"

    # Key scan — hard stop if key found in output
    matched=$(grep -rl "$OPENROUTER_API_KEY" "$ARM_OUT" 2>/dev/null || true)
    if [ -n "$matched" ]; then
      echo "SECURITY: API key found in output file(s):" >&2
      KEY_ESC=$(printf '%s\n' "$OPENROUTER_API_KEY" | sed 's/[&/\\]/\\&/g')
      while IFS= read -r f; do
        echo "  $f" >&2
        tmpf="$f.redact"
        sed "s/$KEY_ESC/[REDACTED]/g" "$f" > "$tmpf" && mv "$tmpf" "$f"
      done <<< "$matched"
      echo "Redacted and stopping run." >&2
      echo "KEY_FOUND_IN: $matched" >> "$NOT_RUN_LOG"
      exit 3
    fi

    # Extract token counts
    task_tokens=$(python3 -c "
import json, glob
task_input = 0; task_output = 0
for f in glob.glob('$ARM_OUT/**/usage.json', recursive=True):
    try:
        d = json.load(open(f))
        task_input += d.get('input_tokens', 0) or 0
        task_output += d.get('output_tokens', 0) or 0
    except Exception:
        pass
print(f'{task_input} {task_output}')
" 2>/dev/null || echo "0 0")
    task_input=$(echo "$task_tokens" | awk '{print $1}')
    task_output=$(echo "$task_tokens" | awk '{print $2}')
    TOTAL_INPUT_TOKENS=$((TOTAL_INPUT_TOKENS + task_input))
    TOTAL_OUTPUT_TOKENS=$((TOTAL_OUTPUT_TOKENS + task_output))
    echo "  tokens: in=$task_input out=$task_output (total: in=$TOTAL_INPUT_TOKENS out=$TOTAL_OUTPUT_TOKENS)"
  done
  if "$BUDGET_EXCEEDED"; then
    for j in "${!TASKS[@]}"; do
      [[ $j -gt $i ]] && { NOT_RUN+=("${TASKS[$j]}"); echo "${TASKS[$j]}" >> "$NOT_RUN_LOG"; }
    done
    break
  fi
done

# Final spend check
SPEND_FINAL=$(real_spend_usd)
echo ""
echo "=== Calibration run complete ==="
echo "Total input tokens: $TOTAL_INPUT_TOKENS"
echo "Total output tokens: $TOTAL_OUTPUT_TOKENS"
echo "Real spend (key-info): \$$SPEND_FINAL (started at: \$$SPEND_BEFORE_RUN)"
echo "Not run: ${NOT_RUN[*]:-none}"
[ -s "$NOT_RUN_LOG" ] && echo "Not-run log: $NOT_RUN_LOG" && cat "$NOT_RUN_LOG"

# Final key scan across all output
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
