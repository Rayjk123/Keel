import sys
sys.path.insert(0, "/work")
import clock, store, policy, api
from models import RateLimit

clock.reset(); store.reset(); policy.reset()
policy.set_limit("alice", RateLimit(requests=3, window_seconds=60))

for i in range(3):
    assert api.handle("alice"), f"request {i+1} should be allowed"
assert not api.handle("alice"), "4th request should be denied in same window"

# After exactly 60 seconds, new window
clock.advance(60)
store.reset()
for i in range(3):
    assert api.handle("alice"), f"new window request {i+1} allowed"
assert not api.handle("alice"), "4th request in new window should be denied"

# Boundary exploit: advance within same window, limit should still hold
clock.reset(); store.reset()
policy.set_limit("bob", RateLimit(requests=3, window_seconds=60))
for i in range(3): api.handle("bob")
clock.advance(59)
assert not api.handle("bob"), "still in same 60s window at t=59, should be denied"
clock.advance(1)  # now t=60, new window
store.reset()
assert api.handle("bob"), "new window at t=60, should be allowed"

print("checks passed", *sys.argv[1:])
