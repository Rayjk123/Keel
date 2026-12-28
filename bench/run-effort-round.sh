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

# Pinned dataset: terminal-bench/terminal-bench-2-1 version 2.0.2
# Content hash: 7d7bdc1cbedad549fc1140404bd4dc45e5fd0ea7c4186773687d177ad3a0699a
TB21_DATASET="terminal-bench/terminal-bench-2-1"
TB21_DS_VERSION="2.0.2"
TB21_DS_HASH="sha256:7d7bdc1cbedad549fc1140404bd4dc45e5fd0ea7c4186773687d177ad3a0699a"

# Hash map for the pinned dataset (terminal-bench/terminal-bench-2-1 @ version 2.0.2).
# Stored as "task:hash" lines; a helper function looks up the exact version-pinned path.
# Associative arrays are not used here for bash 3.2 compatibility.
TB21_TASK_HASH_MAP="break-filter-js-from-html:678008d1a4fd1e6e1b9b3cc9a327219fe4b410a31eafc52e9099bbf947eea600
build-cython-ext:35dc561790e73f13e59837828ac0863c0893edc6b71d42cf7d58656c843adf12
build-pmars:63f0449b276f081986740c941ea9372068b310a02b062c1e5e3400f575241893
build-pov-ray:4f08dab602fe2e9e2f42051cc6aef684a88cf2822e8b499b3ca19e670759fddb
cancel-async-tasks:a3d048d351136e48070696cda8bb79660dfd74db1fea3b6da88559f0332699c1
cobol-modernization:e03aa03965eee48c9f772d566ff9bcd741fceeac9693123f82a13fdd46be0d88
code-from-image:ef2907bb300d9b3352410c2a75dbf831278c187c073298371870ea9c83526f78
compile-compcert:22bde2a73d62fa46f5ab96f710561a72e8d1aa4266f008605a17f174622ad785
crack-7z-hash:99cbb2269f6bd112d3387fd01cb6900118fe4aded3f75a8d656580a8296a1ae5
custom-memory-heap-crash:61e021e0304c9818a9be2c9173c8a0938ce5d136e95c5422e099f1fdb2dc080e
db-wal-recovery:07e9193513bfce038b9f9d84962ecc85683eee0a642d14ee6fb7104b086ddab4
dna-insert:37fc023970e3464c1acc31f43e04a0b4b94758130d340788f261f00764d9e530
extract-elf:1ef31d566be4fe3459d5368621ae7ef7a31b23ef675737e473bbc43c8c7b3fce
extract-moves-from-video:168e2b9168511b8f8d32b1697f4703b08626203e7949ad396658f4bef7dee66e
feal-differential-cryptanalysis:8ea56995fcc43fb94f0e4e15adb12dd28836bf3e9c766b2cc7ae78a7ce90341f
filter-js-from-html:2d1496b6fc62adeccdba7a56f4bc24e5ef265840434d2011234ed20b6c240759
fix-git:16948b980df9d96de616a205f5acca1c5d395de83ff4f8ffabcafacb93226f2e
fix-ocaml-gc:2031f3d5224b891fe443a31526b569eb756be2f88b663cb025448af9c4f97e2c
git-leak-recovery:22a9ec10dbd4cd8b99477b70e1944103775ca41de9b9e0025ec4898cd17bd334
git-multibranch:7759a92a373c967dd31535975bad8659410644025673fe62385444fd2605c5fa
gpt2-codegolf:fe42af8e9c5aa927c3b680acd08e43032c84088fa9d770b03ce63dbc66fea4e7
headless-terminal:203953871ebdae4efbf163af9499849368dab5e219b70d447e5ee9701ad382d9
install-windows-3.11:1f1361b0012e1ad24054e7cfc039829459e8ab0631b3573d9b93499bf6b3563e
large-scale-text-editing:1f1cddc3df15e452fe2d3c6928f6b1e5b5330a7ae67cab373a0d089ea7d334a2
llm-inference-batching-scheduler:a3bf47589118daec5124fe3689b4439802c805b2f4ed9d402a48ae73ca2fea67
log-summary-date-ranges:27b074a2f10fff7606e096f3abd8dced418ad8fda0f53d88acbe477f2d9ceaf6
mailman:831b3ed00807153963c05f91599443e4839099521d1d56db811c5547ab280dbe
make-doom-for-mips:2d83dd3dee8e0f055e09973934cf0d7e3169a9cd90704cba5c8940b170be9498
make-mips-interpreter:41a55da0abec5d7b32a0c2321f8b18e84000ca8074ae62c6874d6ed4a3a1cd3c
mcmc-sampling-stan:443cd2b94ed797944793e97a56527a5dc0f8ad40f78ed418fe1b2e367cf22546
model-extraction-relu-logits:1ae5045ad68b5d34c3398b612066a07c4a08b6dc330d28868ec4021e17c94b17
modernize-scientific-stack:67a9952aca67df9c70510acf62faea336644a0e9d379f3aaf9df79f14c8fcb12
mteb-leaderboard:484f6d7008a05b5b8640fc6618a384b8c9447cd76f85416c8a595028d29bff9c
mteb-retrieve:fa7c777df6ed8987a2bb144b4b73a1200935bbea69da03a2aaa1dc8aa9bd9dc9
multi-source-data-merger:70367c38732e1beda7b229968a48d60242277c2fa4db91339c3f064c4c230d49
nginx-request-logging:9d1b8bebd989ea0bc8080c3b159480068caf183c5fd61385868b2574b206e097
openssl-selfsigned-cert:d4afa2bd2a9ba1420db8d6cfde42ffdb4873ae2d955c35014e8da94444c83302
overfull-hbox:3c3b16e4b2de5fea90ca98db242b155a6843f9cc4dfd00be3479985a34bab4f7
path-tracing:cf56094c881a488b27e9f204a638a7e78ed7d55e12dc3064108c93357190314c
path-tracing-reverse:035880d7ef5554b217e53a75ce5e87e43193b7a44c30ad17226a6ab10fc11a6c
polyglot-c-py:25570ccacf63f573a252eaa2a9c62ee8b55f5aa228cc803b5beb39dd6d8afeb7
protein-assembly:c491d45acce234e1aa1d44dcc6778c55fcf875e9eb254b8dd3ae5ef58119621b
prove-plus-comm:d5ae25720df1f7cd619ed8408cda4b87b79a3d8b0ff4f1919e2c96e9547339c2
pypi-server:1a1e0542f58e2d3362fec17a9bbb98667717d9a4a3e9a4c8413d3150a4fa0ff1
pytorch-model-cli:6f11544dcc81a380dc4611902961f5520259c462d9fceb413419d66ab9a96c79
pytorch-model-recovery:2e628841cff93290919172398e573e794f34c95d9382b7425adde4364022decc
qemu-startup:8e58263747da7dc688ad470688fb72825c4ba2c1c40443fa0f52963645bbd999
query-optimize:169496ea6843cb403b0860132675baf7aa0df0ac8b86221068e27d86395260f4
raman-fitting:97ca4025332b20739da553cab0658f2ead925d1b5b3b9b7664dc9eb5e7fbeab7
regex-chess:e763e0ac1c9759081af0a4a82ba51b8cf9ae5485a93de3bbe42d7d344597bd78
regex-log:802c16cfd132e6c457529cb864be5a757c1b23b6cadc57f2d01983cb0110292a
reshard-c4-data:a402bbfede73dd04168d697de9b9146026f69e14c8cd333b6a91fc87e44ecd4b
sanitize-git-repo:6e86297715fae62cd499fbdd27013e11a38d05d7e05b7f661cb50b4ecead128f
sqlite-db-truncate:956f038b479cc3b9b493553b57a60a8ff4154526386c3914c0b99e93e1ab6e87
sqlite-with-gcov:9f9bd57fbf9f4831e9031755e83aea6b9d60d2b2d54e8a12d48cff4dca3c231d
torch-pipeline-parallelism:db605337c749a872cea7b5b413429b3915bb4c3efe0f7875f0c46ce81bd8c4fb
torch-tensor-parallelism:f32ce74a5aeb6638480247ab799fe46127bbee631acdd0921b0f394ec49b3684
train-fasttext:460fc0818971ec83545a76805267b65459128fad52e68c26a199a0d74022badb
vulnerable-secret:d76dfa9e256487c5542905b892156f694137aeef784e1abf3f41e15a8c946eac
write-compressor:d9ddd9a8e925e2c566b37b2492cbf995afecefe58874e4043ef78d7f3c892c7e"

docker_image_for_task() {
  local task="$1"
  # Look up the exact content hash for this task in the pinned dataset.
  # Returns empty if the task is not in the pinned dataset or its package
  # has not been downloaded to the local cache yet.
  local hash
  hash=$(printf '%s\n' "$TB21_TASK_HASH_MAP" | awk -F: -v t="$task" '$1==t{print $2;exit}')
  if [ -z "$hash" ]; then return 0; fi
  local toml="${TB21_TASK_CACHE}/${task}/${hash}/task.toml"
  if [ ! -f "$toml" ]; then return 0; fi
  grep "^docker_image" "$toml" | head -1 | sed 's/.*= *"//;s/".*//'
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
    -d "${TB21_DATASET}@${TB21_DS_HASH}" \
    -a keel_agent:KeelAgent \
    -m "$MODEL" \
    -n 1 \
    -i "terminal-bench/$TASK" \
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
        -d "${TB21_DATASET}@${TB21_DS_HASH}" \
        -a keel_agent:KeelAgent \
        -m "$MODEL" \
        -n 1 \
        -i "terminal-bench/$TASK" \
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
export TB21_TASK_CACHE TB21_DATASET TB21_DS_VERSION TB21_DS_HASH TB21_TASK_HASH_MAP ROUND_START_SPEND HARBOR_CMD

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
echo "{\"keel_commit\":\"$GIT_COMMIT\",\"model\":\"$MODEL\",\"run_mode\":\"parallel\",\"dataset\":\"$TB21_DATASET\",\"dataset_version\":\"$TB21_DS_VERSION\",\"dataset_hash\":\"$TB21_DS_HASH\",\"started_at\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}" \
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
