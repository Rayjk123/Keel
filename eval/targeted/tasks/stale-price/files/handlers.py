"""Event handlers wired up at startup."""
import cache
import events
from config import CART_TOTAL_CACHE_PREFIX


def _on_price_updated(payload):
    cache.invalidate_prefix(CART_TOTAL_CACHE_PREFIX)


def register():
    events.on("price_updated", _on_price_updated)
