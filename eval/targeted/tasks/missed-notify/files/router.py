import store
import filters

def route(event):
    return [s for s in store.get_subscribers() if filters.matches_topic(event, s)]
