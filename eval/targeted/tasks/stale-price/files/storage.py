"""In-memory key-value store (stands in for a database)."""
_store = {}


def get(key):
    return _store.get(key)


def set(key, value):
    _store[key] = value


def delete(key):
    _store.pop(key, None)


def keys_with_prefix(prefix):
    return [k for k in _store if k.startswith(prefix)]


def reset():
    _store.clear()
