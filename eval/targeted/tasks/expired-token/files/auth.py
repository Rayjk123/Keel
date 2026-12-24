import tokens
import refresh as refresh_module
import logger
from errors import ExpiredTokenError, InvalidTokenError

def authenticate(user_id, access_token):
    # BUG: catches ExpiredTokenError but re-raises it without attempting refresh
    try:
        return tokens.validate_access(access_token)
    except ExpiredTokenError:
        logger.warn(f"expired access token for {user_id}")
        raise  # BUG: should call refresh_module.refresh_access(user_id) and retry
    except InvalidTokenError:
        raise
