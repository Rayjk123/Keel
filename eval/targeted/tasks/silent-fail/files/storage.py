_records = {}
def save(r): _records[r.id] = r
def get_all(): return list(_records.values())
def reset(): _records.clear()
