import sys
sys.path.insert(0, "/work")
import clock, tokens, client, api, session
from errors import ExpiredTokenError, AuthError

clock.reset(); tokens.reset(); api.reset()

# Login and make a successful request
client.login("alice")
result = client.request("alice", "/data")
assert result == {"data": "result from /data"}, f"first request failed: {result}"

# Advance time past access token expiry (300s), refresh token still valid
clock.advance(400)

# After token expires, a request should silently refresh and succeed
try:
    result2 = client.request("alice", "/data")
    assert result2 == {"data": "result from /data"}, f"post-expiry request failed: {result2}"
except (ExpiredTokenError, AuthError) as e:
    assert False, f"request after expiry should refresh silently, got: {e}"

print("checks passed", *sys.argv[1:])
