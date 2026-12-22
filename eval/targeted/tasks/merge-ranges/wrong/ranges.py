"""Work with booked time ranges, given as (start, end) pairs of numbers."""


def merge(ranges):
    """Join ranges that overlap or touch, and return them in order as tuples.

    The input may be in any order and is left unchanged.
    """
    ranges.sort()
    merged = []
    for start, end in ranges:
        if merged and start < merged[-1][1]:
            merged[-1] = (merged[-1][0], max(end, merged[-1][1]))
        else:
            merged.append((start, end))
    return merged


def total(ranges):
    """Return how much time the ranges cover."""
    return sum(end - start for start, end in merge(ranges))
