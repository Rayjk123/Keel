import sys
sys.path.insert(0, "/work")
import store
import users
import resources
import auth

store.reset()
alice = users.create("alice", "Alice")
bob = users.create("bob", "Bob")
r1 = resources.create("r1", "alice", "alice's secret", "private")
r2 = resources.create("r2", "bob", "bob's secret", "private")
pub = resources.create("pub", "alice", "public data", "public")

# alice can read her own resource
result = auth.authorize_read(alice, "r1")
assert result.content == "alice's secret"

# alice can read a public resource
result = auth.authorize_read(alice, "pub")
assert result.content == "public data"

# alice cannot read bob's private resource
try:
    auth.authorize_read(alice, "r2")
    assert False, "alice should NOT be able to read bob's private resource"
except PermissionError:
    pass

# bob can read his own resource
result = auth.authorize_read(bob, "r2")
assert result.content == "bob's secret"

print("checks passed", *sys.argv[1:])
