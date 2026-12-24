import tokens
import refresh as refresh_module
import logger
from errors import ExpiredTokenError, InvalidTokenError

def authenticate(user_id, access_token):
    try:
        return tokens.validate_access(access_token)
    except ExpiredTokenError:
        logger.warn(f"expired access token for {user_id}, refreshing")
        new_token = refresh_module.refresh_access(user_id)
        return tokens.validate_access(new_token)
    except InvalidTokenError:
        raise
