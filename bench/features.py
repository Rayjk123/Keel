import hashlib
import json
import os
import re
import subprocess
import sys
import uuid
from functools import cache
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

ROOT = Path(__file__).resolve().parent.parent
_index_ts = (ROOT / "features" / "index.ts").read_text()
NAMES = re.findall(r"^  (\w+):", _index_ts.split("} as const")[0], re.M)
# Read OFF_BY_DEFAULT from TypeScript DEFAULTS so it stays in sync automatically.
# Looks for `  <name>: false,` lines in the DEFAULTS block.
_defaults_block = _index_ts.split("const DEFAULTS")[1].split("};")[0]
OFF_BY_DEFAULT: frozenset[str] = frozenset(re.findall(r"^\s+(\w+):\s+false", _defaults_block, re.M))


CACHE = ROOT / "bench" / ".cache" / "profiles"
LOOPBACK = ("localhost", "127.0.0.1", "::1")

CHECK = """
import { writeSync } from "node:fs";
import { configure } from "./config.ts";
import { parseFeatures } from "./features/index.ts";
import { newUsage } from "./model.ts";
import { Session } from "./reliability.ts";
const { features, options } = configure(["--config", process.argv[1]], JSON.parse(process.argv[2]));
const chosen = parseFeatures(features);
new Session(newUsage(), chosen, options, "check", "check");
writeSync(1, JSON.stringify(chosen));
process.exit(0);
"""


@cache
def pin(value: str) -> Path:
    path = Path(value)
    path = (path if path.is_absolute() else ROOT / path).resolve()
    if not path.is_file():
        raise ValueError(f"KEEL_PROFILE: no file at {path}")
    data = path.read_bytes()
    pinned = CACHE / hashlib.sha256(data).hexdigest() / path.name
    if not pinned.exists() or pinned.read_bytes() != data:
        pinned.parent.mkdir(parents=True, exist_ok=True)
        partial = pinned.with_name(f"{uuid.uuid4().hex}.partial")
        partial.touch(mode=0o600)
        partial.write_bytes(data)
        partial.replace(pinned)
    if pinned != path:
        pinned.parent.chmod(0o700)
        pinned.chmod(path.stat().st_mode & 0o777)
    return pinned


def profile_path() -> Path | None:
    value = os.environ.get("KEEL_PROFILE")
    return pin(value) if value else None


@cache
def resolve(path: Path, spec: str, overrides: tuple[tuple[str, str], ...]) -> dict[str, bool]:
    env = json.dumps({"FEATURES": spec, **dict(overrides)})
    try:
        checked = subprocess.run(["node", "--input-type=module", "-e", CHECK, str(path), env], cwd=ROOT, capture_output=True, text=True, timeout=30)
    except subprocess.TimeoutExpired as e:
        raise ValueError("KEEL_PROFILE: checking the profile took too long") from e
    except OSError as e:
        raise ValueError(f"KEEL_PROFILE: node is needed to check the profile ({e})") from e
    if checked.returncode:
        lines = [l for l in checked.stderr.splitlines() if re.match(r"\w*Error: ", l)]
        raise ValueError(f"KEEL_PROFILE: {lines[0] if lines else checked.stderr.strip()}")
    return json.loads(checked.stdout)


def profile() -> dict:
    path = profile_path()
    if path is None:
        return {}
    settings = json.loads(path.read_text())
    if isinstance(settings, dict) and isinstance(settings.get("verificationGraph"), str):
        raise ValueError("KEEL_PROFILE: write the verification graph inside the profile, because a separate file is not copied into benchmark containers")
    parse(os.environ.get("KEEL_FEATURES", ""), {"profile": True})
    if settings.get("connection") == "claude-code":
        raise ValueError("KEEL_PROFILE: the claude-code connection uses your own sign-in on this machine, so it can't run in benchmark containers. Use the anthropic connection.")
    return settings


def profile_label(spec: str = "") -> str:
    path = profile_path()
    if path is None:
        return ""
    name = re.sub(r"[^a-z0-9.]+", "-", path.stem.lower()).strip("-")[:40]
    listed = json.loads(path.read_text()).get("features") or {}
    own = {n: v.get("control") != "off" if isinstance(v, dict) else v for n, v in listed.items()}
    chosen = parse(spec, {"profile": True})
    extra = [f"{'with' if chosen.get(n) else 'without'}-{n.replace('_', '-')}" for n in sorted({*own, *chosen} - {*NAMES}) if bool(own.get(n)) != bool(chosen.get(n))]
    extra += [f"{word}-{os.environ[key]}" for word, key in (("steps", "KEEL_MAX_STEPS"), ("window", "KEEL_CONTEXT_WINDOW"), ("provider", "KEEL_PROVIDER"), ("budget", "KEEL_TIME_BUDGET_MS")) if os.environ.get(key)]
    if os.environ.get("KEEL_BASE_URL"):
        extra.append("server-" + hashlib.sha256(os.environ["KEEL_BASE_URL"].encode()).hexdigest()[:12])
    return "-".join([*extra, "profile", name, hashlib.sha256(path.read_bytes()).hexdigest()[:16]])


def base_url(settings: dict, default: str) -> str | None:
    if os.environ.get("KEEL_BASE_URL"):
        return os.environ["KEEL_BASE_URL"]
    url = settings.get("baseUrl")
    if not url:
        return None if settings.get("connection") == "anthropic" else default
    parts = urlsplit(url)
    if parts.hostname not in LOOPBACK:
        return url
    port = f":{parts.port}" if parts.port else ""
    return urlunsplit(parts._replace(netloc=f"host.docker.internal{port}"))


def overrides(settings: dict) -> dict[str, str]:
    found = {
        "TRACE": os.environ.get("KEEL_TRACE") or (None if settings.get("trace") else "metrics"),
        "MAX_STEPS": os.environ.get("KEEL_MAX_STEPS"),
        "EFFORT": os.environ.get("KEEL_EFFORT"),
        "CONTEXT_WINDOW": os.environ.get("KEEL_CONTEXT_WINDOW"),
        "PROVIDER": os.environ.get("KEEL_PROVIDER"),
        "TIME_BUDGET_MS": os.environ.get("KEEL_TIME_BUDGET_MS"),
    }
    return {name: value for name, value in found.items() if value}


def parse(spec: str = "", settings: dict | None = None) -> dict[str, bool]:
    if settings:
        return dict(resolve(profile_path(), spec, tuple(overrides({}).items())))
    features = {n: n not in OFF_BY_DEFAULT for n in NAMES}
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


def harness(features: dict[str, bool], label: str = "", budget_ms: int | None = None) -> str:
    base = "native-tools" if features["native_tools"] else "baseline"
    parts: list[str] = [base]
    for n in NAMES:
        if n == "native_tools":
            continue
        on = features[n]
        if n in OFF_BY_DEFAULT:
            # Off-by-default: label it only when explicitly on.
            if on:
                parts.append(f"with-{n.replace('_', '-')}")
        else:
            # On-by-default: label it only when explicitly off.
            if not on:
                parts.append(f"no-{n.replace('_', '-')}")
    if budget_ms is not None:
        parts.append(f"budget-{budget_ms}")
    if label:
        parts.append(label)
    name = "-".join(parts)
    if not label or len(name) <= 150:
        return name
    return "-".join([base, "settings", hashlib.sha256(name.encode()).hexdigest()[:16], label[label.rfind("profile-"):]])


def trial(features: dict[str, bool]) -> str:
    return "native-tools" if features["native_tools"] else "text-and-bash"


if __name__ == "__main__":
    command, spec = sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else ""
    try:
        os.environ["KEEL_FEATURES"] = spec or os.environ.get("KEEL_FEATURES", "")
        settings = profile()
        if command == "pin":
            print(profile_path() or "")
        elif command == "window":
            print(settings.get("contextWindow", ""))
        elif command == "harness":
            print(harness(parse(spec, settings), profile_label(spec)))
        else:
            print(trial(parse(spec, settings)))
    except ValueError as e:
        sys.exit(str(e))
