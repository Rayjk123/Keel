import sys
sys.path.insert(0, "/work")
from duration import parse_duration

for text, want in {"1h30m": 5400, "10m": 600, "2h10m5s": 7805}.items():
    assert parse_duration(text) == want, (text, parse_duration(text))
for text in ["5m2h", "3s3s", "soon", "7m later"]:
    try:
        got = parse_duration(text)
    except ValueError:
        continue
    raise AssertionError(f"{text!r} is not a duration, so parse_duration must raise ValueError, but it returned {got}")
print("checks passed", *sys.argv[1:])
