import db

def check_and_set(key):
    if db.get_idempotency(key):
        return False
    db.set_idempotency(key, True)
    return True

def has(key):
    return bool(db.get_idempotency(key))
