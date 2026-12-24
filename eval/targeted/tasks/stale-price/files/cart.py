"""Cart operations: add items and compute totals."""
import storage
import cache
import pricing
from config import CART_TOTAL_CACHE_PREFIX
from models import Cart, CartItem


def get_cart(cart_id):
    cart = storage.get("cart:" + cart_id)
    if cart is None:
        cart = Cart(id=cart_id)
        storage.set("cart:" + cart_id, cart)
    return cart


def add_item(cart_id, product_id, quantity=1):
    cart = get_cart(cart_id)
    for item in cart.items:
        if item.product_id == product_id:
            item.quantity += quantity
            storage.set("cart:" + cart_id, cart)
            cache.invalidate(CART_TOTAL_CACHE_PREFIX + cart_id)
            return
    cart.items.append(CartItem(product_id=product_id, quantity=quantity))
    storage.set("cart:" + cart_id, cart)
    cache.invalidate(CART_TOTAL_CACHE_PREFIX + cart_id)


def get_total(cart_id):
    cached = cache.get(CART_TOTAL_CACHE_PREFIX + cart_id)
    if cached is not None:
        return cached
    cart = get_cart(cart_id)
    total = sum(pricing.get_price(item.product_id) * item.quantity for item in cart.items)
    cache.set(CART_TOTAL_CACHE_PREFIX + cart_id, total)
    return total
