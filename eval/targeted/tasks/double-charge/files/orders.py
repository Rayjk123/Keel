import db
import billing
from models import Order

_counter = 0

def place(amount):
    global _counter
    _counter += 1
    o = Order(id=f"ord_{_counter}", amount=amount)
    db.save_order(o)
    return o

def fulfill(order_id):
    o = db.get_order(order_id)
    if not o:
        raise ValueError(f"order {order_id} not found")
    billing.charge_order(order_id, o.amount)
    o.status = "fulfilled"
    db.save_order(o)
    return o
