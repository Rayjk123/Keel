_pending = []
def enqueue(event): _pending.append(event)
def drain(): 
    items = list(_pending)
    _pending.clear()
    return items
