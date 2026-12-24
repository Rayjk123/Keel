import clock
from config import WINDOW_SECONDS

def current_window(client_id):
    # Wrong: uses modulo instead of floor division, so the window resets every
    # WINDOW_SECONDS seconds but the key cycles through values 0..59, causing
    # collisions between different windows.
    t = int(clock.now())
    window_id = t % WINDOW_SECONDS
    return f"{client_id}:{window_id}"
