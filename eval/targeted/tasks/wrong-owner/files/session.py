_current = {}
def set_user(uid): _current["uid"] = uid
def get_user_id(): return _current.get("uid")
def clear(): _current.clear()
