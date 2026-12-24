import sys
sys.path.insert(0, "/work")
import store, channels, subscribers, events, publisher

store.reset(); channels.reset()

subscribers.register("s1", "user.", "email")
subscribers.register("s2", "order.", "webhook")
subscribers.register("s3", "user.", "sms")

events.emit("user.created", {"name": "Alice"})
events.emit("user.deleted", {"name": "Bob"})
events.emit("order.placed", {"amount": 50})
publisher.flush()

sent = channels.get_sent()
email_events = [n for n in sent if n["channel"] == "email"]
webhook_events = [n for n in sent if n["channel"] == "webhook"]
sms_events = [n for n in sent if n["channel"] == "sms"]

assert len(email_events) == 2, f"email channel should get 2 events (got {len(email_events)})"
assert len(webhook_events) == 1, f"webhook channel should get 1 event (got {len(webhook_events)})"
assert len(sms_events) == 2, f"sms channel should get 2 events (got {len(sms_events)})"

log = store.get_log()
assert len(log) == 5, f"5 deliveries expected, got {len(log)}"

print("checks passed", *sys.argv[1:])
