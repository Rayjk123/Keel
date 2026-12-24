"""Event handlers wired up at startup."""
import cache
import events
from config import CART_TOTAL_CACHE_PREFIX, PRICE_CACHE_PREFIX


def _on_price_updated(payload):
    # Wrong: invalidates only the specific product price, not cart totals.
    cache.invalidate(PRICE_CACHE_PREFIX + payload["product_id"])


def register():
    events.on("price_updated", _on_price_updated)
