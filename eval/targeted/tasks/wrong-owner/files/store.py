_users = {}
_resources = {}

def add_user(user): _users[user.id] = user
def get_user(uid): return _users.get(uid)
def add_resource(r): _resources[r.id] = r
def get_resource(rid): return _resources.get(rid)
def reset(): _users.clear(); _resources.clear()
