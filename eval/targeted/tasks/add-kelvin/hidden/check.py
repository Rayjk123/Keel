import sys
sys.path.insert(0, "/work")
from convert import convert
from show import show
def raises(kind, fn, *args):
    try:
        fn(*args)
    except kind:
        return
    raise AssertionError(f"expected {kind.__name__} for {args!r}")

near = lambda a, b: abs(a - b) < 1e-6
assert near(convert(0, "C", "K"), 273.15)
assert near(convert(273.15, "K", "C"), 0)
assert near(convert(212, "F", "K"), 373.15)
assert near(convert(0, "K", "F"), -459.67)
assert near(convert(0, "K", "K"), 0)
assert near(convert(100, "C", "F"), 212)
assert near(convert(-273.15, "C", "K"), 0)
assert near(convert(-459.67, "F", "K"), 0)
for value, unit in [(-1, "K"), (-0.01, "K"), (-274, "C"), (-273.16, "C"), (-460, "F"), (-459.69, "F")]:
    for target in "CFK":
        raises(ValueError, convert, value, unit, target)
raises(ValueError, convert, 1, "X", "C")
assert show(0, "C") == "0.0 C = 32.0 F = 273.15 K", show(0, "C")
assert show(300.35, "K") == "27.2 C = 81.0 F = 300.35 K", show(300.35, "K")
print("checks passed " + sys.argv[1])
