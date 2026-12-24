import store
from models import Resource
def create(rid, owner_id, content, visibility="private"):
    r = Resource(id=rid, owner_id=owner_id, content=content, visibility=visibility)
    store.add_resource(r)
    return r
def get(rid): return store.get_resource(rid)
