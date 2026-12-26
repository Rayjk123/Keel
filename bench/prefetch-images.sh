#!/usr/bin/env bash
# Prefetch Docker images for all 60 TB 2.0 tuning tasks one at a time.
# Checks macOS free disk floor before each pull.
# Usage: cd /tmp/keel-study-prep && bash bench/prefetch-images.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
WORKTREE="$(cd "$SCRIPT_DIR/.." && pwd)"
PULL_LIST="$SCRIPT_DIR/image-prefetch-list.txt"
DISK_FLOOR_GIB="${DISK_FLOOR_GIB:-20}"  # stop if macOS free falls below this

# Build pull list from task.toml files if not present
if [ ! -f "$PULL_LIST" ]; then
  echo "Building image pull list from task.toml files..."
  python3 - << 'PYEOF'
import os, json, subprocess, sys

cache_dir = os.path.expanduser("~/.cache/harbor/tasks")
split_file = "/tmp/tb20-split.json"
if not os.path.isfile(split_file):
    print(f"ERROR: {split_file} not found", file=sys.stderr); sys.exit(1)

with open(split_file) as f:
    tuning = json.load(f)["tuning"]

out_path = os.environ.get("PULL_LIST", "/tmp/image-prefetch-list.txt")
with open(out_path, "w") as out:
    for task in tuning:
        for root, dirs, files in os.walk(cache_dir):
            if "task.toml" in files and os.path.basename(root) == task:
                with open(os.path.join(root, "task.toml")) as f:
                    for line in f:
                        if "docker_image" in line and "=" in line and not line.strip().startswith("#"):
                            img = line.split("=", 1)[1].strip().strip('"')
                            out.write(f"{task}\t{img}\n")
                break
print(f"Written pull list to {out_path}")
PYEOF
fi

if [ ! -f "$PULL_LIST" ]; then
  # Fallback: list was written to /tmp
  PULL_LIST="/tmp/image-prefetch-list.txt"
fi

echo "Pull list: $PULL_LIST"
total=$(wc -l < "$PULL_LIST" | tr -d ' ')
echo "Total tasks: $total"
echo "Disk floor: ${DISK_FLOOR_GIB} GiB"
echo ""

free_gib() { df -g /System/Volumes/Data | awk 'NR==2{print $4}'; }

# docker-credential-desktop can hang waiting for the macOS keychain.
# Use an empty temporary DOCKER_CONFIG to bypass the credential helper
# (all these images are public — no authentication needed).
ANON_DOCKER_CONFIG="$(mktemp -d)"
echo '{}' > "$ANON_DOCKER_CONFIG/config.json"
DOCKER_SOCKET="unix:///Users/panda/.docker/run/docker.sock"
trap "rm -rf '$ANON_DOCKER_CONFIG'" EXIT

anon_pull() {
  DOCKER_CONFIG="$ANON_DOCKER_CONFIG" DOCKER_HOST="$DOCKER_SOCKET" \
    docker pull --platform linux/amd64 "$1" 2>&1
}

n=0
skipped=0
pulled=0
failed=0

while IFS=$'\t' read -r task img; do
  n=$((n + 1))
  echo "[$n/$total] $task"
  echo "  Image: $img"

  # Check if already cached
  if docker image inspect "$img" >/dev/null 2>&1; then
    echo "  CACHED (skipping)"
    skipped=$((skipped + 1))
    continue
  fi

  # Check disk floor
  free=$(free_gib)
  if [ "$free" -lt "$DISK_FLOOR_GIB" ]; then
    echo "  STOP: macOS free disk ${free} GiB < ${DISK_FLOOR_GIB} GiB floor"
    break
  fi
  echo "  macOS free: ${free} GiB — pulling..."

  if anon_pull "$img" | tail -3; then
    pulled=$((pulled + 1))
    echo "  Pulled OK"
  else
    echo "  FAILED — continuing"
    failed=$((failed + 1))
  fi
done < "$PULL_LIST"

echo ""
echo "Done: $pulled pulled, $skipped already cached, $failed failed out of $total tasks"
echo "macOS free disk: $(free_gib) GiB"
