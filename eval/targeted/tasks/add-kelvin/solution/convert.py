"""Convert temperatures between units."""


def to_celsius(value, unit):
    if unit == "C":
        return value
    if unit == "F":
        return (value - 32) * 5 / 9
    if unit == "K":
        return value - 273.15
    raise ValueError(f"unknown unit: {unit}")


def from_celsius(value, unit):
    if unit == "C":
        return value
    if unit == "F":
        return value * 9 / 5 + 32
    if unit == "K":
        return value + 273.15
    raise ValueError(f"unknown unit: {unit}")


def convert(value, source, target):
    celsius = to_celsius(value, source)
    if celsius < -273.15:
        raise ValueError(f"below absolute zero: {value} {source}")
    return from_celsius(celsius, target)
