import auth
import session
from errors import AuthError

def check_auth(user_id):
    s = session.get(user_id)
    if not s:
        raise AuthError("no session")
    return auth.authenticate(user_id, s["access"])
