import logger
_events = []

def record(event_type, data):
    logger.log(f"AUDIT {event_type} {data}")
    _events.append({"type": event_type, "data": data})

def get_events(): return list(_events)
def reset(): _events.clear()
