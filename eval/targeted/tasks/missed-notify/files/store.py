_subscribers = []
_log = []

def add_subscriber(s): _subscribers.append(s)
def get_subscribers(): return list(_subscribers)
def log_notification(event_id, subscriber_id): _log.append((event_id, subscriber_id))
def get_log(): return list(_log)
def reset(): _subscribers.clear(); _log.clear()
