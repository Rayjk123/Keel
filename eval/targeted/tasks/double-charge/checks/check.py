import sys
sys.path.insert(0, "/work")
import db, audit, logger, orders

db.reset(); audit.reset(); logger.reset()

# Simulate two webhooks for the same order (network retry scenario)
o = orders.place(99.99)
import api
api.handle_payment_webhook(o.id)
api.handle_payment_webhook(o.id)  # duplicate

charges = db.all_charges()
captured = [c for c in charges if c.status == "captured"]
assert len(captured) == 1, f"expected exactly 1 captured charge, got {len(captured)}: {[(c.id, c.order_id) for c in captured]}"

events = audit.get_events()
charge_created = [e for e in events if e["type"] == "charge.created"]
assert len(charge_created) == 1, f"expected 1 charge.created event, got {len(charge_created)}"

print("checks passed", *sys.argv[1:])
