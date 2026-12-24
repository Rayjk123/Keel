"""Simple synchronous event bus."""
_handlers = {}


def on(event_type, handler):
    _handlers.setdefault(event_type, []).append(handler)


def emit(event_type, payload):
    for handler in _handlers.get(event_type, []):
        handler(payload)


def reset():
    _handlers.clear()
