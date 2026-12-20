import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
NAMES = re.findall(r"^  (\w+):", (ROOT / "features" / "index.ts").read_text().split("} as const")[0], re.M)


def parse(spec: str = "") -> dict[str, bool]:
    features = dict.fromkeys(NAMES, True)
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


def harness(features: dict[str, bool]) -> str:
    base = "native-tools" if features["native_tools"] else "baseline"
    return "-".join([base, *(f"no-{n.replace('_', '-')}" for n in NAMES if n != "native_tools" and not features[n])])


def trial(features: dict[str, bool]) -> str:
    return "native-tools" if features["native_tools"] else "text-and-bash"


if __name__ == "__main__":
    try:
        chosen = parse(sys.argv[2] if len(sys.argv) > 2 else "")
    except ValueError as e:
        sys.exit(str(e))
    print(harness(chosen) if sys.argv[1] == "harness" else trial(chosen))
