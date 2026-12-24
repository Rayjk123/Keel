import sys
sys.path.insert(0, "/work")
import clock, tokens, client, api, session, logger
from errors import ExpiredTokenError, AuthError, InvalidTokenError

clock.reset(); tokens.reset(); api.reset(); logger.reset()

client.login("bob")
assert client.request("bob", "/profile") == {"data": "result from /profile"}

# Access expires, refresh valid
clock.advance(400)
try:
    r = client.request("bob", "/profile")
    assert r == {"data": "result from /profile"}, f"unexpected: {r}"
except (ExpiredTokenError, AuthError) as e:
    assert False, f"transparent refresh expected, got: {e}"

# Second expired request should also succeed (token was refreshed)
r2 = client.request("bob", "/settings")
assert r2 == {"data": "result from /settings"}

# When refresh token also expires, should raise
clock.reset(); tokens.reset(); api.reset()
client.login("carol")
clock.advance(90000)  # > 24h, both tokens expired
try:
    client.request("carol", "/data")
    assert False, "should raise when both tokens are expired"
except (ExpiredTokenError, AuthError):
    pass

# Different users are independent
clock.reset(); tokens.reset(); api.reset()
client.login("u1")
client.login("u2")
clock.advance(400)
assert client.request("u1", "/x") == {"data": "result from /x"}
assert client.request("u2", "/x") == {"data": "result from /x"}

logs = logger.get()
assert any("refresh" in msg for _, msg in logs), "should log a refresh"

print("checks passed", *sys.argv[1:])
