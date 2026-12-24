import roles
from config import PUBLIC_VISIBILITY

def can_read(user, resource):
    if resource.visibility == PUBLIC_VISIBILITY:
        return True
    if roles.is_admin(user):
        return True
    # Wrong: checks name instead of id
    return resource.owner_id == user.name
