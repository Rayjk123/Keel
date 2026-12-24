_data = {}
def get(key): return _data.get(key)
def set(key, val): _data[key] = val
def delete(key): _data.pop(key, None)
def reset(): _data.clear()
