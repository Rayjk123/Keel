import middleware
from errors import AuthError

_calls = []

def call(user_id, endpoint):
    try:
        uid = middleware.check_auth(user_id)
        _calls.append({"user_id": uid, "endpoint": endpoint, "ok": True})
        return {"data": f"result from {endpoint}"}
    except AuthError as e:
        _calls.append({"user_id": user_id, "endpoint": endpoint, "ok": False, "error": str(e)})
        raise

def get_calls(): return list(_calls)
def reset(): _calls.clear()
