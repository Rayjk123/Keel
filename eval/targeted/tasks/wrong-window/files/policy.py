from config import MAX_REQUESTS_PER_WINDOW
from models import RateLimit

_overrides = {}

def get_limit(client_id):
    override = _overrides.get(client_id)
    if override:
        return override
    return RateLimit(requests=MAX_REQUESTS_PER_WINDOW, window_seconds=60)

def set_limit(client_id, limit):
    _overrides[client_id] = limit

def reset():
    _overrides.clear()
