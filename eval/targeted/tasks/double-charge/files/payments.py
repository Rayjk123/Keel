import db
import audit
from models import Charge

_counter = 0

def create_charge(order_id, amount):
    global _counter
    _counter += 1
    c = Charge(id=f"ch_{_counter}", order_id=order_id, amount=amount)
    db.save_charge(c)
    audit.record("charge.created", {"charge_id": c.id, "order_id": order_id, "amount": amount})
    return c

def capture(charge_id):
    c = db.get_charge(charge_id)
    if not c:
        raise ValueError(f"charge {charge_id} not found")
    c.status = "captured"
    db.save_charge(c)
    audit.record("charge.captured", {"charge_id": charge_id, "order_id": c.order_id})
    return c
