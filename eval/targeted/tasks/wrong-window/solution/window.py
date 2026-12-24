import clock
from config import WINDOW_SECONDS

def current_window(client_id):
    t = int(clock.now())
    window_id = t // WINDOW_SECONDS
    return f"{client_id}:{window_id}"
