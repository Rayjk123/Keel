import payments
import idempotency
import audit
import db

def charge_order(order_id, amount):
    key = f"charge:{order_id}"
    # Wrong: checks order object status, not idempotency key
    o = db.get_order(order_id)
    if o and o.status == "fulfilled":
        return None
    charge = payments.create_charge(order_id, amount)
    payments.capture(charge.id)
    return charge
