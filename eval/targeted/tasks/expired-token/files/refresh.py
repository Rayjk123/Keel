import tokens
import session
import logger
from errors import ExpiredTokenError, InvalidTokenError

def refresh_access(user_id):
    s = session.get(user_id)
    if not s or not s.get("refresh"):
        raise InvalidTokenError("no refresh token available")
    user = tokens.validate_refresh(s["refresh"])
    new_access = tokens.issue_access(user)
    session.update_access(user_id, new_access)
    logger.info(f"refreshed access token for {user_id}")
    return new_access
