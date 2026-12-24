_orders = {}
_charges = {}
_idempotency = {}

def save_order(o): _orders[o.id] = o
def get_order(oid): return _orders.get(oid)
def save_charge(c): _charges[c.id] = c
def get_charge(cid): return _charges.get(cid)
def all_charges(): return list(_charges.values())
def set_idempotency(key, value): _idempotency[key] = value
def get_idempotency(key): return _idempotency.get(key)
def reset(): _orders.clear(); _charges.clear(); _idempotency.clear()
