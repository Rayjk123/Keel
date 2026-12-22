"""Print a temperature in every unit."""
from convert import convert

UNITS = {"C": "{:.1f} C", "F": "{:.1f} F"}


def show(value, unit):
    return " = ".join(form.format(convert(value, unit, name)) for name, form in UNITS.items())
