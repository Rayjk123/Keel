"""Default settings, and settings given by the user."""

DEFAULTS = {
    "name": "worker",
    "network": {"host": "localhost", "timeout": 30},
    "limits": {"jobs": 4},
}


def load(given):
    """Return the defaults with the user's settings on top."""
    settings = dict(DEFAULTS)
    for key, value in given.items():
        if isinstance(value, dict):
            settings[key].update(value)
        else:
            settings[key] = value
    return settings
