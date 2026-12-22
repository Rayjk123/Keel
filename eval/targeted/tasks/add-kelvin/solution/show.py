"""Print a temperature in every unit."""
from convert import convert

UNITS = {"C": "{:.1f} C", "F": "{:.1f} F", "K": "{:.2f} K"}


def show(value, unit):
    return " = ".join(form.format(convert(value, unit, name)) for name, form in UNITS.items())
