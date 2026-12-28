#!/usr/bin/env bash
# Tests for run-effort-round.sh: relative cost stop (Fix 1), KEEL_* unset (Fix 2),
# non-zero exit on missing run (Fix 4).
#
# Uses stub curl, harbor, and docker commands; never touches real APIs or Docker.
# Run from any directory: bash bench/test_run_effort_round.sh
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$REPO/bench/run-effort-round.sh"
PASS=0; FAIL=0

ok()   { echo "PASS: $1"; PASS=$((PASS+1)); }
fail() { echo "FAIL: $1${2:+  — $2}"; FAIL=$((FAIL+1)); }
check_exit() {
  local desc="$1" got="$2" want="$3"
  [[ "$got" == "$want" ]] && ok "$desc" || fail "$desc" "exit=$got want=$want"
}

TMPDIR_T=$(mktemp -d)
trap 'rm -rf "$TMPDIR_T"; rm -rf "$REPO/runs/tb21-effort-round/erf-test-"*' EXIT

FAKE_BIN="$TMPDIR_T/bin"
mkdir -p "$FAKE_BIN"

# Minimal task lists (1 tuning task, 1 held-out task)
printf 'cancel-async-tasks\n' > "$TMPDIR_T/tuning.txt"
printf 'crack-7z-hash\n'       > "$TMPDIR_T/held.txt"

# Fake key file
printf 'OPENROUTER_API_KEY=sk-or-test-xxxxxxxxxxxxxxxx\n' > "$TMPDIR_T/key.env"

# TB 2.1 cache dir with a package entry for cancel-async-tasks
TB21_CACHE="$TMPDIR_T/tb21-cache"
mkdir -p "$TB21_CACHE/cancel-async-tasks/a3d048d351136e48070696cda8bb79660dfd74db1fea3b6da88559f0332699c1"
cat > "$TB21_CACHE/cancel-async-tasks/a3d048d351136e48070696cda8bb79660dfd74db1fea3b6da88559f0332699c1/task.toml" <<'TOML'
name = "terminal-bench/cancel-async-tasks"
docker_image = "alexgshaw/cancel-async-tasks:test"
TOML

# Fake docker: image inspect and docker info always succeed
cat > "$FAKE_BIN/docker" <<'SH'
#!/usr/bin/env bash
exit 0
SH
chmod +x "$FAKE_BIN/docker"

# Fake df: always reports 100 GiB free (Linux df -g would fail without this)
cat > "$FAKE_BIN/df" <<'SH'
#!/usr/bin/env bash
printf 'Filesystem     1G-blocks  Used Available Use%% Mounted on\n'
printf '/dev/disk1       500       100       100   50%% /\n'
SH
chmod +x "$FAKE_BIN/df"

# Fake harbor (default): writes a graded result.json so .done is created
cat > "$FAKE_BIN/harbor" <<'SH'
#!/usr/bin/env bash
OUT=""; TASK=""; JOBNAME=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -o) OUT="$2";       shift 2 ;;
    -i) TASK="$2";      shift 2 ;;
    --job-name) JOBNAME="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [[ -n "$OUT" && -n "$JOBNAME" ]]; then
  TRIAL_DIR="$OUT/$JOBNAME/trial-0001"
  mkdir -p "$TRIAL_DIR"
  printf '{"reward_valid":true,"reward":1.0}\n' > "$TRIAL_DIR/result.json"
fi
exit 0
SH
chmod +x "$FAKE_BIN/harbor"

# run_script RUN_NAME VAR=VAL...
# Runs the script with base env + extra overrides; writes output to out-<RUN_NAME>.txt.
# Always returns exit code (never propagates failure).
run_script() {
  local run_name="$1"; shift
  EXIT_RS=0
  RUN="$run_name" \
    OPENROUTER_KEY_FILE="$TMPDIR_T/key.env" \
    TUNING_LIST="$TMPDIR_T/tuning.txt" \
    HELD_OUT_LIST="$TMPDIR_T/held.txt" \
    TB21_TASK_CACHE="$TB21_CACHE" \
    HARBOR_CMD="$FAKE_BIN/harbor" \
    BENCH_PYTHON=python3 \
    PATH="$FAKE_BIN:$PATH" \
    env "$@" bash "$SCRIPT" > "$TMPDIR_T/out-$run_name.txt" 2>&1 || EXIT_RS=$?
  echo "$EXIT_RS"
}

# ===== Test A: round should not stop at $20 all-time when start was $7 =====
# Key starts at $7 all-time. COST_LIMIT_USD=$20 means stop at $20 of ROUND spend
# ($7+$20=$27 all-time). Curl always returns $7, so round spend = $0.
# The old code (absolute check) would also pass here, but we verify the script
# does NOT exit 2 when all-time is $20.01 while round spend is only $13.01.
CURL_N_A="$TMPDIR_T/curl_n_a"; printf '0\n' > "$CURL_N_A"
cat > "$FAKE_BIN/curl" <<SH
#!/usr/bin/env bash
n=\$(cat "$CURL_N_A"); n=\$((n+1)); printf '%d\n' \$n > "$CURL_N_A"
# First call (start): \$7.  Subsequent: \$20.01 (all-time, round spend = \$13.01)
if [[ \$n -eq 1 ]]; then printf '{"data":{"usage":7.000000}}\n'
else printf '{"data":{"usage":20.010000}}\n'
fi
SH
chmod +x "$FAKE_BIN/curl"
EXIT_A=$(run_script "erf-test-a" COST_LIMIT_USD=20.00)
[[ "$EXIT_A" != "2" ]] \
  && ok "Fix1: not stopped at \$20 all-time (round spend \$13.01 < \$20)" \
  || fail "Fix1: incorrectly stopped at \$20 all-time (absolute check bug)"

# ===== Test B: stop when round spend >= $20 =====
# Key starts at $7, curl returns $27.01 on second call → round spend = $20.01 → stop.
CURL_N_B="$TMPDIR_T/curl_n_b"; printf '0\n' > "$CURL_N_B"
cat > "$FAKE_BIN/curl" <<SH
#!/usr/bin/env bash
n=\$(cat "$CURL_N_B"); n=\$((n+1)); printf '%d\n' \$n > "$CURL_N_B"
if [[ \$n -eq 1 ]]; then printf '{"data":{"usage":7.000000}}\n'
else printf '{"data":{"usage":27.010000}}\n'
fi
SH
chmod +x "$FAKE_BIN/curl"
EXIT_B=$(run_script "erf-test-b" COST_LIMIT_USD=20.00)
check_exit "Fix1: stops at round spend >= \$20 (exit 2)" "$EXIT_B" "2"
grep -q "round spend" "$TMPDIR_T/out-erf-test-b.txt" \
  && ok "Fix1: 'round spend' printed in stop message" \
  || fail "Fix1: 'round spend' not found in output"

# ===== Test C: restart reads saved start spend, does not re-query =====
# First run: curl returns $7 → saves round-start-spend.txt
CURL_N_C="$TMPDIR_T/curl_n_c"; printf '0\n' > "$CURL_N_C"
cat > "$FAKE_BIN/curl" <<SH
#!/usr/bin/env bash
n=\$(cat "$CURL_N_C"); n=\$((n+1)); printf '%d\n' \$n > "$CURL_N_C"
printf '{"data":{"usage":7.000000}}\n'
SH
chmod +x "$FAKE_BIN/curl"
run_script "erf-test-c" COST_LIMIT_USD=20.00 > /dev/null 2>&1; true
START_FILE_C="$REPO/runs/tb21-effort-round/erf-test-c/terminal-bench-2.1/round-start-spend.txt"
[[ -f "$START_FILE_C" ]] \
  && ok "Fix1: round-start-spend.txt written on first run" \
  || fail "Fix1: round-start-spend.txt not created"
SAVED_C=$(cat "$START_FILE_C" 2>/dev/null || echo "")
[[ "$SAVED_C" == "7.000000" ]] \
  && ok "Fix1: saved start spend is 7.000000" \
  || fail "Fix1: saved start spend is '$SAVED_C' (want 7.000000)"

# Second run (restart): curl now returns $12 for all calls, but saved start is $7
cat > "$FAKE_BIN/curl" <<'SH'
#!/usr/bin/env bash
printf '{"data":{"usage":12.000000}}\n'
SH
chmod +x "$FAKE_BIN/curl"
run_script "erf-test-c" COST_LIMIT_USD=20.00 > /dev/null 2>&1; true
grep -q "Resuming" "$TMPDIR_T/out-erf-test-c.txt" \
  && ok "Fix1: restart prints 'Resuming' and uses saved start" \
  || fail "Fix1: no 'Resuming' in restart output"
SAVED_C2=$(cat "$START_FILE_C" 2>/dev/null || echo "")
[[ "$SAVED_C2" == "7.000000" ]] \
  && ok "Fix1: restart did not overwrite saved start spend" \
  || fail "Fix1: start spend changed on restart to '$SAVED_C2'"

# ===== Test D: KEEL_EFFORT is unset before harbor runs (Fix 2) =====
KEEL_EFFORT_LOG="$TMPDIR_T/keel_effort_logged.txt"
cat > "$FAKE_BIN/harbor" <<SH
#!/usr/bin/env bash
OUT=""; TASK=""; JOBNAME=""
while [[ \$# -gt 0 ]]; do
  case "\$1" in
    -o) OUT="\$2";       shift 2 ;;
    -i) TASK="\$2";      shift 2 ;;
    --job-name) JOBNAME="\$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf '%s\n' "\${KEEL_EFFORT:-__unset__}" >> "$KEEL_EFFORT_LOG"
if [[ -n "\$OUT" && -n "\$JOBNAME" ]]; then
  TRIAL_DIR="\$OUT/\$JOBNAME/trial-0001"
  mkdir -p "\$TRIAL_DIR"
  printf '{"reward_valid":true,"reward":1.0}\n' > "\$TRIAL_DIR/result.json"
fi
exit 0
SH
chmod +x "$FAKE_BIN/harbor"
cat > "$FAKE_BIN/curl" <<'SH'
#!/usr/bin/env bash
printf '{"data":{"usage":7.000000}}\n'
SH
chmod +x "$FAKE_BIN/curl"
run_script "erf-test-d" COST_LIMIT_USD=20.00 KEEL_EFFORT=low > /dev/null 2>&1; true
if [[ -f "$KEEL_EFFORT_LOG" ]]; then
  if grep -q "^low$" "$KEEL_EFFORT_LOG"; then
    fail "Fix2: KEEL_EFFORT=low reached harbor (should have been unset)"
  else
    ok "Fix2: KEEL_EFFORT was unset before harbor ran"
  fi
else
  fail "Fix2: harbor was never invoked"
fi
# Restore default harbor
cat > "$FAKE_BIN/harbor" <<'SH'
#!/usr/bin/env bash
OUT=""; TASK=""; JOBNAME=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -o) OUT="$2";       shift 2 ;;
    -i) TASK="$2";      shift 2 ;;
    --job-name) JOBNAME="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [[ -n "$OUT" && -n "$JOBNAME" ]]; then
  TRIAL_DIR="$OUT/$JOBNAME/trial-0001"
  mkdir -p "$TRIAL_DIR"
  printf '{"reward_valid":true,"reward":1.0}\n' > "$TRIAL_DIR/result.json"
fi
exit 0
SH
chmod +x "$FAKE_BIN/harbor"

# ===== Test E: missing TB 2.1 image entry → non-zero exit (Fix 3 + Fix 4) =====
# Empty TB21 cache: docker_image_for_task returns "" → task skipped → 0/3 graded → exit 1
TB21_EMPTY="$TMPDIR_T/tb21-empty"
mkdir -p "$TB21_EMPTY"
cat > "$FAKE_BIN/curl" <<'SH'
#!/usr/bin/env bash
printf '{"data":{"usage":7.000000}}\n'
SH
chmod +x "$FAKE_BIN/curl"
EXIT_E=0
RUN=erf-test-e \
  OPENROUTER_KEY_FILE="$TMPDIR_T/key.env" \
  TUNING_LIST="$TMPDIR_T/tuning.txt" \
  HELD_OUT_LIST="$TMPDIR_T/held.txt" \
  TB21_TASK_CACHE="$TB21_EMPTY" \
  HARBOR_CMD="$FAKE_BIN/harbor" \
  BENCH_PYTHON=python3 \
  COST_LIMIT_USD=20.00 \
  PATH="$FAKE_BIN:$PATH" \
  bash "$SCRIPT" > "$TMPDIR_T/out-erf-test-e.txt" 2>&1 || EXIT_E=$?
check_exit "Fix4+Fix3: no TB 2.1 entry → exit 1" "$EXIT_E" "1"
grep -qE "not ready|not graded|WARNING.*run" "$TMPDIR_T/out-erf-test-e.txt" \
  && ok "Fix4: missing run mentioned in output" \
  || fail "Fix4: no missing/not-graded text in output"

# ===== Test F: complete round (all 3 arms graded) exits 0 (Fix 4 regression) =====
# TB21 cache has an entry; default harbor writes graded result.json for all arms.
cat > "$FAKE_BIN/harbor" <<'SH'
#!/usr/bin/env bash
OUT=""; TASK=""; JOBNAME=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -o) OUT="$2";       shift 2 ;;
    -i) TASK="$2";      shift 2 ;;
    --job-name) JOBNAME="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [[ -n "$OUT" && -n "$JOBNAME" ]]; then
  TRIAL_DIR="$OUT/$JOBNAME/trial-0001"
  mkdir -p "$TRIAL_DIR"
  printf '{"reward_valid":true,"reward":1.0}\n' > "$TRIAL_DIR/result.json"
fi
exit 0
SH
chmod +x "$FAKE_BIN/harbor"
cat > "$FAKE_BIN/curl" <<'SH'
#!/usr/bin/env bash
printf '{"data":{"usage":7.000000}}\n'
SH
chmod +x "$FAKE_BIN/curl"
EXIT_F=$(run_script "erf-test-f" COST_LIMIT_USD=20.00)
check_exit "Fix4: complete round (all graded) exits 0" "$EXIT_F" "0"
grep -q "Graded runs: 3 / 3" "$TMPDIR_T/out-erf-test-f.txt" \
  && ok "Fix4: 'Graded runs: 3 / 3' printed for complete round" \
  || fail "Fix4: 'Graded runs: 3 / 3' not found in complete-round output"

# ===== SUMMARY =====
echo ""
echo "Results: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ] || exit 1
