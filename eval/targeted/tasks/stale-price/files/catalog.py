"""Product catalog: add, get, and update products."""
import storage
import cache
import events
from config import PRICE_CACHE_PREFIX
from models import Product


def add_product(product):
    storage.set("product:" + product.id, product)
    cache.invalidate(PRICE_CACHE_PREFIX + product.id)


def get_product(product_id):
    return storage.get("product:" + product_id)


def update_price(product_id, new_price):
    product = get_product(product_id)
    if product is None:
        raise KeyError(product_id)
    product.price = new_price
    storage.set("product:" + product_id, product)
    # Invalidate the per-product price cache.
    cache.invalidate(PRICE_CACHE_PREFIX + product_id)
    # Notify subscribers that this product's price changed.
    events.emit("price_updated", {"product_id": product_id, "new_price": new_price})
