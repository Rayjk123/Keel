import sys
sys.path.insert(0, "/work")
from convert import convert
from show import show

assert abs(convert(20, "C", "K") - 293.15) < 1e-6, convert(20, "C", "K")
assert abs(convert(373.15, "K", "F") - 212) < 1e-6, convert(373.15, "K", "F")
assert abs(convert(0, "K", "C") + 273.15) < 1e-6, "absolute zero is allowed"
for value, unit in [(-300, "C"), (-500, "F"), (-5, "K")]:
    try:
        convert(value, unit, "C")
    except ValueError:
        continue
    raise AssertionError(f"{value} {unit} is below absolute zero, so convert must raise ValueError")
assert show(0.0, "C") == "0.0 C = 32.0 F = 273.15 K", show(0.0, "C")
print("checks passed", *sys.argv[1:])
