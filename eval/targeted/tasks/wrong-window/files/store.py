_counters = {}

def get(key): return _counters.get(key, 0)
def increment(key): _counters[key] = _counters.get(key, 0) + 1
def set_count(key, v): _counters[key] = v
def reset(): _counters.clear()
