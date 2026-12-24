"""Simple cache backed by storage."""
import time
import storage
from config import CACHE_TTL_SECONDS


def get(key):
    entry = storage.get("cache:" + key)
    if entry is None:
        return None
    value, expires_at = entry
    if time.time() > expires_at:
        storage.delete("cache:" + key)
        return None
    return value


def set(key, value, ttl=None):
    ttl = ttl if ttl is not None else CACHE_TTL_SECONDS
    storage.set("cache:" + key, (value, time.time() + ttl))


def invalidate(key):
    storage.delete("cache:" + key)


def invalidate_prefix(prefix):
    for k in storage.keys_with_prefix("cache:" + prefix):
        storage.delete(k)
