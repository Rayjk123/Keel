import clock
from config import WINDOW_SECONDS

def current_window(client_id):
    t = int(clock.now())
    # BUG: divides by WINDOW_SECONDS - 1 instead of WINDOW_SECONDS,
    # creating windows that are 1 second too short and don't align properly.
    window_id = t // (WINDOW_SECONDS - 1)
    return f"{client_id}:{window_id}"
