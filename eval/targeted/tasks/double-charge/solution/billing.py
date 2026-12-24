import payments
import idempotency
import audit

def charge_order(order_id, amount):
    key = f"charge:{order_id}"
    if not idempotency.check_and_set(key):
        audit.record("charge.duplicate_skipped", {"order_id": order_id})
        return None
    charge = payments.create_charge(order_id, amount)
    payments.capture(charge.id)
    return charge
