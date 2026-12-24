import sys
sys.path.insert(0, "/work")
import db, audit, logger, orders

db.reset(); audit.reset(); logger.reset()

o = orders.place(50.0)
import api
api.handle_payment_webhook(o.id)
api.handle_payment_webhook(o.id)
api.handle_payment_webhook(o.id)  # three identical webhooks

charges = db.all_charges()
captured = [c for c in charges if c.status == "captured"]
assert len(captured) == 1, f"exactly 1 captured charge required, got {len(captured)}"
assert all(c.order_id == o.id for c in captured)

events = audit.get_events()
created = [e for e in events if e["type"] == "charge.created"]
assert len(created) == 1, f"exactly 1 charge.created required, got {len(created)}"

o2 = orders.place(25.0)
api.handle_payment_webhook(o2.id)
api.handle_payment_webhook(o2.id)
all_captured = [c for c in db.all_charges() if c.status == "captured"]
assert len(all_captured) == 2, f"2 orders should have 1 charge each, got {len(all_captured)}"

print("checks passed", *sys.argv[1:])
