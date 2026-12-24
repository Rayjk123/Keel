"""Utility helpers."""


def format_price(amount):
    return f"${amount:.2f}"


def summarize_cart(cart_id, total):
    return f"Cart {cart_id}: {format_price(total)}"
