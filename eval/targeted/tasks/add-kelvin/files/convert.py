"""Convert temperatures between units."""


def to_celsius(value, unit):
    if unit == "C":
        return value
    if unit == "F":
        return (value - 32) * 5 / 9
    raise ValueError(f"unknown unit: {unit}")


def from_celsius(value, unit):
    if unit == "C":
        return value
    if unit == "F":
        return value * 9 / 5 + 32
    raise ValueError(f"unknown unit: {unit}")


def convert(value, source, target):
    return from_celsius(to_celsius(value, source), target)
