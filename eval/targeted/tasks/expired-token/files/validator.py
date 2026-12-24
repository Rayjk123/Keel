from errors import AuthError

def require_valid(result):
    if isinstance(result, AuthError):
        raise result
    return result
