import sys
sys.path.insert(0, "/work")
from duration import parse_duration as f
def raises(kind, fn, *args):
    try:
        fn(*args)
    except kind:
        return
    raise AssertionError(f"expected {kind.__name__} for {args!r}")

for text, want in {"1h30m": 5400, "45s": 45, "10m": 600, "2h": 7200, "1h5s": 3605, "1h02m03s": 3723, "0s": 0, "90m": 5400, "120s": 120, "2m3s": 123, "100h": 360000}.items():
    assert f(text) == want, (text, f(text))
for bad in ["", "h", "30", "5x", "1h30", "30m1h", "1m2m", "1h 30m", "-5s", "1.5h", "5s!", "x5s"]:
    raises(ValueError, f, bad)
print("checks passed " + sys.argv[1])
