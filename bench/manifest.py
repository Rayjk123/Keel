import hashlib
import json
import os
import platform
import subprocess
import sys
import tempfile
from datetime import datetime
from pathlib import Path

import features

ROOT = Path(__file__).resolve().parent.parent
SOURCES = sorted([*ROOT.glob("*.ts"), *ROOT.glob("features/*.ts"), *ROOT.glob("protocols/*.ts")])
CONTEXT_FIELDS = (
    "context_window", "window_source", "trims", "emergency_trims", "compactions",
    "failed_compactions", "overflow_retries", "summary_requests", "summary_input_tokens", "summary_output_tokens",
)
SUBSETS = ["terminal-bench-4.0", "terminal-bench-4.1", "terminal-bench-2.0", "aider-polyglot", "swebench-lite"]


def out(*cmd: str) -> str:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=20).stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        return ""


def main() -> None:
    run, model = sys.argv[1], sys.argv[2]
    try:
        settings = features.profile()
        chosen = features.parse(os.environ.get("KEEL_FEATURES", ""), settings)
    except ValueError as e:
        sys.exit(str(e))
    manifest = {
        "run": run,
        "trial": os.environ.get("TRIAL") or features.trial(chosen),
        "started": datetime.now().astimezone().isoformat(timespec="seconds"),
        "model": model,
        "model_name": model.split("/", 1)[-1],
        "harness": os.environ.get("HARNESS") or features.harness(chosen, features.profile_label(os.environ.get("KEEL_FEATURES", "")), int(os.environ["KEEL_TIME_BUDGET_MS"]) if os.environ.get("KEEL_TIME_BUDGET_MS") else None),
        "features": chosen,
        "trace": os.environ.get("KEEL_TRACE") or settings.get("trace", "metrics"),
        "effort": os.environ.get("KEEL_EFFORT") or settings.get("effort", "default"),
        **({"time_budget_ms": int(os.environ["KEEL_TIME_BUDGET_MS"])} if os.environ.get("KEEL_TIME_BUDGET_MS") else {}),
        "provider": os.environ.get("KEEL_PROVIDER") or settings.get("provider", "default"),
        "context_window": int(os.environ["KEEL_CONTEXT_WINDOW"]) if os.environ.get("KEEL_CONTEXT_WINDOW") else settings.get("contextWindow", "default"),
        **({"profile": {
            "name": path.name,
            "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
            "settings": settings,
            "overrides": {k: v for k, v in features.overrides(settings).items() if k.lower() not in ("trace",)},
        }} if (path := features.profile_path()) else {}),
        "keel_commit": out("git", "-C", str(ROOT), "rev-parse", "HEAD"),
        "agent_ts_sha256": hashlib.sha256((ROOT / "agent.ts").read_bytes()).hexdigest(),
        "tools_ts_sha256": hashlib.sha256((ROOT / "tools.ts").read_bytes()).hexdigest(),
        "source_sha256": {str(p.relative_to(ROOT)): hashlib.sha256(p.read_bytes()).hexdigest() for p in SOURCES},
        "workers": int(os.environ.get("WORKERS", "2")),
        "machine": {
            "os": platform.platform(),
            "cpus": os.cpu_count(),
            "docker": out("docker", "version", "--format", "{{.Server.Version}}"),
            "harbor": out("harbor", "--version"),
            "ollama": out("ollama", "--version"),
        },
        "subsets": {
            name: (ROOT / "bench" / "subsets" / f"{name}.txt").read_text().split() for name in SUBSETS
        },
    }
    target = ROOT / "runs" / manifest["trial"] / run
    target.mkdir(parents=True, exist_ok=True)
    text = json.dumps(manifest, indent=2) + "\n"
    if path:
        handle, name = tempfile.mkstemp(prefix=".manifest-", dir=target)
        with os.fdopen(handle, "w") as file:
            file.write(text)
        partial = Path(name)
        partial.chmod(path.stat().st_mode & 0o777)
        partial.replace(target / "manifest.json")
    else:
        (target / "manifest.json").write_text(text)


if __name__ == "__main__":
    main()
