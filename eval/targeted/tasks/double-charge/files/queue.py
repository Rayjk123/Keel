_pending = []
def enqueue(item): _pending.append(item)
def drain():
    items = list(_pending)
    _pending.clear()
    return items
