from config import MAX_RETRIES

def with_retry(fn, *args):
    for attempt in range(MAX_RETRIES):
        try:
            return fn(*args)
        except Exception:
            if attempt == MAX_RETRIES - 1:
                raise
    return None
