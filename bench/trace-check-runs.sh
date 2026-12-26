#!/usr/bin/env bash
# Run 2 short tasks through all 3 arms for trace validation.
# After completion, run check-traces.py to verify arm differences and serving_provider.
#
# Tasks: cobol-modernization, crack-7z-hash (both cached, 900s timeout)
# Arms: B (default), bare (all features off), C (no context management)
#
# Usage: cd /tmp/keel-study-prep
#        source ~/.openrouter-1.env
#        export KEEL_API_KEY="$OPENROUTER_API_KEY"
#        bash bench/trace-check-runs.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR/.."

MODEL="openrouter/deepseek/deepseek-v4.1-flash-1214"
OUT="runs/tb20-study/openrouter-deepseek-deepseek-v4.1-flash-1214/terminal-bench-2.0"
DATASET="terminal-bench@2.0"

TASKS=("cobol-modernization" "crack-7z-hash")
ARMS=(B bare C)
PROFILES=(profiles/deepseek-openrouter.json profiles/deepseek-bare.json profiles/deepseek-no-context-management.json)

# Check key
if [ -z "${OPENROUTER_API_KEY:-}" ]; then
  source ~/.openrouter-1.env || { echo "ERROR: no key"; exit 1; }
fi
export KEEL_API_KEY="$OPENROUTER_API_KEY"
export PYTHONPATH="$PWD/bench"

GIT_COMMIT=$(git rev-parse HEAD 2>/dev/null || echo "unknown")
echo "Keel commit: $GIT_COMMIT"
echo "Model: $MODEL"
echo "Tasks: ${TASKS[*]}"
echo ""

for task_id in "${TASKS[@]}"; do
  for i in "${!ARMS[@]}"; do
    arm="${ARMS[$i]}"
    profile="${PROFILES[$i]}"
    echo "--- $task_id / arm $arm ---"
    KEEL_PROFILE="$PWD/$profile" harbor run \
      -d "$DATASET" \
      -a keel_agent:KeelAgent \
      -m "$MODEL" \
      -n 1 \
      -i "$task_id" \
      -o "$OUT/$task_id/$arm" \
      --job-name "trace-check-${task_id}-${arm}" \
      2>&1 | tail -5
    echo ""
  done
done

echo "=== Trace check results ==="
python3 bench/check-traces.py
