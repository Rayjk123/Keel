import sys
sys.path.insert(0, "/work")
import store, channels, subscribers, events, publisher

store.reset(); channels.reset()
subscribers.register("s_user", "user.", "email")
subscribers.register("s_order", "order.", "webhook")
subscribers.register("s_audit", "user.", "audit_log")

events.emit("user.login", {"uid": "u1"})
events.emit("user.logout", {"uid": "u1"})
events.emit("order.shipped", {"order": "o1"})
events.emit("payment.received", {"amount": 50})
publisher.flush()

sent = channels.get_sent()
email = [n for n in sent if n["channel"] == "email"]
webhook = [n for n in sent if n["channel"] == "webhook"]
audit = [n for n in sent if n["channel"] == "audit_log"]

assert len(email) == 2, f"email channel: expected 2, got {len(email)}"
assert len(webhook) == 1, f"webhook channel: expected 1, got {len(webhook)}"
assert len(audit) == 2, f"audit_log channel: expected 2, got {len(audit)}"
assert all(n["payload"]["topic"] != "payment.received" for n in sent), "payment.received should not be delivered"

print("checks passed", *sys.argv[1:])
