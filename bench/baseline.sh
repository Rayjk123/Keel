#!/usr/bin/env bash
# Runs the benchmark subsets for each model in MODELS: Terminal-Bench 4.0, Terminal-Bench 2.0, Aider Polyglot, then SWE-bench Lite.
set -u
cd "$(dirname "$0")/.."
export PATH="$HOME/.local/bin:$PATH"
export PYTHONPATH="$PWD/bench"
MODELS="${MODELS:?list one or more models, e.g. ollama/qwen3-coder:30b}"
WORKERS="${WORKERS:-2}"
KEEL_FEATURES="${KEEL_FEATURES:-}"
export KEEL_PROFILE="${PROFILE:-${KEEL_PROFILE:-}}"
if [ -n "$KEEL_PROFILE" ]; then
  export KEEL_EFFORT="${EFFORT:-${KEEL_EFFORT:-}}"
  CONTEXT_WINDOW="${CONTEXT_WINDOW:-${KEEL_CONTEXT_WINDOW:-}}"
  export KEEL_CONTEXT_WINDOW="$CONTEXT_WINDOW"
else
  export KEEL_EFFORT="${EFFORT:-}"
fi
MIN_FREE_GB="${MIN_FREE_GB:-15}"
if [ -z "${BENCH_PYTHON:-}" ]; then
  if [ -x bench/.venv/bin/python ]; then BENCH_PYTHON=bench/.venv/bin/python; else BENCH_PYTHON=python3; fi
fi
if [ -n "$KEEL_PROFILE" ]; then
  KEEL_PROFILE="$("$BENCH_PYTHON" bench/features.py pin "$KEEL_FEATURES")" || exit 1
fi
HARNESS="${HARNESS:-$("$BENCH_PYTHON" bench/features.py harness "$KEEL_FEATURES")}" || exit 1
TRIAL="${TRIAL:-$("$BENCH_PYTHON" bench/features.py trial "$KEEL_FEATURES")}" || exit 1
PROFILE_WINDOW="$("$BENCH_PYTHON" bench/features.py window "$KEEL_FEATURES")" || exit 1
export WORKERS HARNESS KEEL_FEATURES TRIAL

DOCKER_ROOT="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null)"
[ -d "$DOCKER_ROOT" ] || DOCKER_ROOT=/
free_gb() { df -Pk "$DOCKER_ROOT" | awk 'NR==2 {print int($4 / 1048576)}'; }

tidy_images() {
  docker images --format '{{.Repository}}:{{.Tag}} {{.ID}}' | grep -E '^(alexgshaw/|harborframework/terminal-bench|swebench/)' | awk '{print $2}' | sort -u | xargs docker rmi >/dev/null 2>&1
}

guard() {
  while sleep 60; do
    [ "$(free_gb)" -lt "$MIN_FREE_GB" ] && tidy_images
    if [ "$(free_gb)" -lt "$MIN_FREE_GB" ]; then
      echo "stopping: under ${MIN_FREE_GB} GB free" >&2
      pkill -P $$ -f 'harbor|swebench_lite' ; kill $$
    fi
  done
}
guard &
GUARD=$!
trap 'kill $GUARD 2>/dev/null' EXIT

pick() { sed 's/^/-i /' "bench/subsets/$1.txt" | tr '\n' ' '; }

for MODEL in $MODELS; do
  case "$MODEL" in
    ollama/*) [ -n "$PROFILE_WINDOW" ] && export KEEL_CONTEXT_WINDOW="${CONTEXT_WINDOW:-}" || export KEEL_CONTEXT_WINDOW="${CONTEXT_WINDOW:-32768}" ;;
    *) export KEEL_CONTEXT_WINDOW="${CONTEXT_WINDOW:-}" ;;
  esac
  slug="$(echo "${MODEL#*/}" | tr -c 'A-Za-z0-9.\n' '-' | sed 's/-*$//')"
  if [ -z "${RUN:-}" ]; then
    RUN="$slug"
    [ "$HARNESS" != "baseline" ] && RUN="$RUN-$HARNESS"
    [ -n "$KEEL_EFFORT" ] && RUN="$RUN-$KEEL_EFFORT"
  fi
  mkdir -p "runs/$TRIAL/$RUN"
  "$BENCH_PYTHON" bench/manifest.py "$RUN" "$MODEL"
  echo "=== $MODEL ($RUN)"

  harbor run -d terminal-bench/terminal-bench@4 -a keel_agent:KeelAgent -m "$MODEL" -n "$WORKERS" $(pick terminal-bench-4.0) -o "runs/$TRIAL/$RUN/terminal-bench-4.0" --job-name "$RUN"
  harbor run -d terminal-bench/terminal-bench@5 -a keel_agent:KeelAgent -m "$MODEL" -n "$WORKERS" $(pick terminal-bench-4.1) -o "runs/$TRIAL/$RUN/terminal-bench-4.1" --job-name "$RUN"
  harbor run -d terminal-bench@2.0 -a keel_agent:KeelAgent -m "$MODEL" -n "$WORKERS" $(pick terminal-bench-2.0) -o "runs/$TRIAL/$RUN/terminal-bench-2.0" --job-name "$RUN"
  harbor run -d aider/aider-polyglot -a keel_agent:KeelAgent -m "$MODEL" -n "$WORKERS" $(pick aider-polyglot) -o "runs/$TRIAL/$RUN/aider-polyglot" --job-name "$RUN"
  "$BENCH_PYTHON" bench/swebench_lite.py --run-id "$RUN" --out "runs/$TRIAL/$RUN/swebench-lite" --workers "$WORKERS" --model "${MODEL#*/}" -i $(cat bench/subsets/swebench-lite.txt)
  unset RUN
done
"$BENCH_PYTHON" bench/summarize.py
