import tokens
import session
import permissions
import resources
import logger

def authenticate(token):
    user = tokens.validate(token)
    if not user:
        raise PermissionError("invalid token")
    session.set_user(user.id)
    return user

def authorize_read(user, resource_id):
    r = resources.get(resource_id)
    if r is None:
        raise KeyError(resource_id)
    if not permissions.can_read(user, r):
        raise PermissionError(f"user {user.id} cannot read resource {resource_id}")
    return r
