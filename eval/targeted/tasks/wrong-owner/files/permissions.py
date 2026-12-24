import roles
from config import PUBLIC_VISIBILITY

def can_read(user, resource):
    if resource.visibility == PUBLIC_VISIBILITY:
        return True
    if roles.is_admin(user):
        return True
    return _is_owner(user, resource)

def _is_owner(user, resource):
    # BUG: != should be ==
    return resource.owner_id != user.id
