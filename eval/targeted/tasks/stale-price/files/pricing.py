"""Fetch the current price of a product, with caching."""
import cache
import catalog
from config import PRICE_CACHE_PREFIX


def get_price(product_id):
    cached = cache.get(PRICE_CACHE_PREFIX + product_id)
    if cached is not None:
        return cached
    product = catalog.get_product(product_id)
    if product is None:
        raise KeyError(product_id)
    price = product.price
    cache.set(PRICE_CACHE_PREFIX + product_id, price)
    return price
