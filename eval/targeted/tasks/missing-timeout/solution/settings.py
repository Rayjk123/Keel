"""Default settings, and settings given by the user."""
import copy

DEFAULTS = {
    "name": "worker",
    "network": {"host": "localhost", "timeout": 30, "retry": {"count": 3, "wait": 1}},
    "limits": {"jobs": 4},
}


def load(given):
    """Return the defaults with the user's settings on top."""
    return merge(copy.deepcopy(DEFAULTS), given)


def merge(base, extra):
    for key, value in extra.items():
        if isinstance(value, dict) and isinstance(base.get(key), dict):
            merge(base[key], value)
        else:
            base[key] = copy.deepcopy(value)
    return base
