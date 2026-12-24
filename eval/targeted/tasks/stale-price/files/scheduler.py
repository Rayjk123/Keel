"""Scheduled jobs (price sync, cache warm-up, etc.)."""
import catalog
import cache
from config import PRICE_CACHE_PREFIX


def warm_price_cache():
    """Pre-populate the price cache for all products."""
    import storage
    for key in storage.keys_with_prefix("product:"):
        product_id = key[len("product:"):]
        product = catalog.get_product(product_id)
        if product:
            cache.set(PRICE_CACHE_PREFIX + product_id, product.price)


def clear_expired():
    """Remove expired cache entries (no-op here; TTL handled lazily)."""
    pass
