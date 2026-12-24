"""Input validation helpers."""


def validate_price(price):
    if not isinstance(price, (int, float)):
        raise TypeError(f"price must be a number, got {type(price).__name__}")
    if price < 0:
        raise ValueError(f"price must be non-negative, got {price}")
    return float(price)


def validate_quantity(qty):
    if not isinstance(qty, int) or qty < 1:
        raise ValueError(f"quantity must be a positive integer, got {qty!r}")
    return qty
