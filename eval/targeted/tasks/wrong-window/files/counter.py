import store
import window

def count(client_id):
    key = window.current_window(client_id)
    return store.get(key)

def increment(client_id):
    key = window.current_window(client_id)
    store.increment(key)
    return store.get(key)
