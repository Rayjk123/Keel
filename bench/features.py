import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
NAMES = re.findall(r"^  (\w+):", (ROOT / "features" / "index.ts").read_text().split("} as const")[0], re.M)


CHECK = 'import { configure } from "./config.ts"; configure(["--config", process.argv[1]], {});'


def profile_path() -> Path | None:
    value = os.environ.get("KEEL_PROFILE")
    if not value:
        return None
    path = Path(value)
    return (path if path.is_absolute() else ROOT / path).resolve()


def profile() -> dict:
    path = profile_path()
    if path is None:
        return {}
    if not path.is_file():
        raise ValueError(f"KEEL_PROFILE: no file at {path}")
    try:
        checked = subprocess.run(["node", "--input-type=module", "-e", CHECK, str(path)], cwd=ROOT, capture_output=True, text=True, timeout=30)
    except OSError as e:
        raise ValueError(f"KEEL_PROFILE: node is needed to check the profile ({e})") from e
    if checked.returncode:
        lines = [l for l in checked.stderr.splitlines() if re.match(r"\w*Error: ", l)]
        raise ValueError(f"KEEL_PROFILE: {lines[0] if lines else checked.stderr.strip()}")
    settings = json.loads(path.read_text())
    if settings.get("connection") == "claude-code":
        raise ValueError("KEEL_PROFILE: the claude-code connection uses your own sign-in on this machine, so it can't run in benchmark containers. Use the anthropic connection.")
    return settings


def profile_label() -> str:
    path = profile_path()
    if path is None:
        return ""
    name = re.sub(r"[^a-z0-9.]+", "-", path.stem.lower()).strip("-")
    return f"profile-{name}-{hashlib.sha256(path.read_bytes()).hexdigest()[:8]}"


def base_url(settings: dict, default: str) -> str | None:
    return os.environ.get("KEEL_BASE_URL") or (None if settings.get("connection") == "anthropic" else default)


def overrides(settings: dict) -> dict[str, str]:
    found = {
        "TRACE": os.environ.get("KEEL_TRACE") or (None if settings.get("trace") else "metrics"),
        "MAX_STEPS": os.environ.get("KEEL_MAX_STEPS"),
        "EFFORT": os.environ.get("KEEL_EFFORT"),
        "CONTEXT_WINDOW": os.environ.get("KEEL_CONTEXT_WINDOW"),
    }
    return {name: value for name, value in found.items() if value}


def parse(spec: str = "", settings: dict | None = None) -> dict[str, bool]:
    features = dict.fromkeys(NAMES, True)
    for name, value in ((settings or {}).get("features") or {}).items():
        if name in features:
            features[name] = value.get("control") != "off" if isinstance(value, dict) else value
    for token in re.split(r"[\s,]+", spec.strip()):
        if not token:
            continue
        if token in ("all", "none"):
            features = dict.fromkeys(NAMES, token == "all")
            continue
        name = token.lstrip("+-")
        if name not in features:
            raise ValueError(f"FEATURES: unknown feature {name!r}. Use all, none, or +name / -name with: {', '.join(NAMES)}")
        features[name] = not token.startswith("-")
    return features


def harness(features: dict[str, bool], label: str = "") -> str:
    base = "native-tools" if features["native_tools"] else "baseline"
    return "-".join([base, *(f"no-{n.replace('_', '-')}" for n in NAMES if n != "native_tools" and not features[n]), *([label] if label else [])])


def trial(features: dict[str, bool]) -> str:
    return "native-tools" if features["native_tools"] else "text-and-bash"


if __name__ == "__main__":
    try:
        settings = profile()
        if sys.argv[1] == "window":
            print(settings.get("contextWindow", ""))
            sys.exit()
        chosen = parse(sys.argv[2] if len(sys.argv) > 2 else "", settings)
    except ValueError as e:
        sys.exit(str(e))
    print(harness(chosen, profile_label()) if sys.argv[1] == "harness" else trial(chosen))
