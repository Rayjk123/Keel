import storage

def save(user_id, access, refresh):
    storage.set(f"session:{user_id}", {"access": access, "refresh": refresh})

def get(user_id):
    return storage.get(f"session:{user_id}")

def update_access(user_id, access):
    s = storage.get(f"session:{user_id}")
    if s:
        s["access"] = access
        storage.set(f"session:{user_id}", s)
