import clock
from config import ACCESS_TOKEN_TTL, REFRESH_TOKEN_TTL
from errors import ExpiredTokenError, InvalidTokenError
import storage

_counter = 0

def issue_access(user_id):
    global _counter
    _counter += 1
    token = f"acc_{_counter}_{user_id}"
    storage.set(f"acc:{token}", {"user_id": user_id, "exp": clock.now() + ACCESS_TOKEN_TTL})
    return token

def issue_refresh(user_id):
    global _counter
    _counter += 1
    token = f"ref_{_counter}_{user_id}"
    storage.set(f"ref:{token}", {"user_id": user_id, "exp": clock.now() + REFRESH_TOKEN_TTL})
    return token

def validate_access(token):
    data = storage.get(f"acc:{token}")
    if not data:
        raise InvalidTokenError("unknown token")
    if data["exp"] <= clock.now():
        raise ExpiredTokenError("token expired")
    return data["user_id"]

def validate_refresh(token):
    data = storage.get(f"ref:{token}")
    if not data:
        raise InvalidTokenError("unknown refresh token")
    if data["exp"] <= clock.now():
        raise ExpiredTokenError("refresh token expired")
    return data["user_id"]

def reset(): 
    global _counter
    _counter = 0
    storage.reset()
