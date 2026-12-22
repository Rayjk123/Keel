"""Read short durations such as 45s, 10m or 1h30m."""
import re

UNITS = {"h": 3600, "m": 60, "s": 1}


def parse_duration(text):
    """Return the number of seconds in text.

    A duration is one or more parts, each a whole number and a unit: h, m or s.
    Units appear at most once and in that order. Anything else raises ValueError.
    """
    match = re.fullmatch(r"(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?", text)
    if not text or not match:
        raise ValueError(f"not a duration: {text!r}")
    return sum(int(n or 0) * size for n, size in zip(match.groups(), UNITS.values()))
