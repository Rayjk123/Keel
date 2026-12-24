import sys
sys.path.insert(0, "/work")
import clock, store, policy, api
from models import RateLimit

clock.reset(); store.reset(); policy.reset()
policy.set_limit("c1", RateLimit(requests=5, window_seconds=60))

# First 5 requests succeed
for i in range(5):
    assert api.handle("c1"), f"request {i+1} should be allowed"

# 6th request in same window must be denied
assert not api.handle("c1"), "6th request should be denied"

# A client must NOT get 10 requests in 60 seconds by straddling a window boundary.
# If the window is exactly 60s, the counter at t=59 must still be from the t=0 window.
clock.reset(); store.reset()
policy.set_limit("c2", RateLimit(requests=5, window_seconds=60))
for i in range(5):
    api.handle("c2")
# At t=59 we are still inside the same 60-second window (0..59).
clock.advance(59)
assert not api.handle("c2"), "at t=59s, still same 60s window — 6th request should be denied"

print("checks passed", *sys.argv[1:])
