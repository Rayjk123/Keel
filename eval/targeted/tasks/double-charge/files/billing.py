import payments
import idempotency
import audit

def charge_order(order_id, amount):
    key = f"charge:{order_id}"
    # BUG: idempotency check is AFTER create_charge, so a duplicate call
    # still creates a charge before it can be stopped.
    charge = payments.create_charge(order_id, amount)
    if not idempotency.check_and_set(key):
        audit.record("charge.duplicate_skipped", {"order_id": order_id})
        return None
    payments.capture(charge.id)
    return charge
