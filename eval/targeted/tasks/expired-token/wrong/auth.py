import tokens
import session
import refresh as refresh_module
import logger
from errors import ExpiredTokenError, InvalidTokenError

def authenticate(user_id, access_token):
    # Wrong: refreshes but doesn't use the new token; re-validates the old expired one
    try:
        return tokens.validate_access(access_token)
    except ExpiredTokenError:
        logger.warn(f"expired access token for {user_id}, refreshing")
        refresh_module.refresh_access(user_id)  # refreshes but ignores return value
        return tokens.validate_access(access_token)  # still validates old expired token
    except InvalidTokenError:
        raise
