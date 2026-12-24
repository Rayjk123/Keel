import store
from models import User
def create(uid, name, role="user"):
    u = User(id=uid, name=name, role=role)
    store.add_user(u)
    return u
def get(uid): return store.get_user(uid)
