_events = []
def record(ev): _events.append(ev)
def get(): return list(_events)
def reset(): _events.clear()
