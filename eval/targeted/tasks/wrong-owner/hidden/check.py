import sys
sys.path.insert(0, "/work")
import store, users, resources, auth

store.reset()
alice = users.create("alice", "Alice")
bob = users.create("bob", "Bob")
resources.create("r-alice", "alice", "alice's data", "private")
resources.create("r-bob", "bob", "bob's data", "private")
resources.create("r-pub", "alice", "public", "public")

assert auth.authorize_read(alice, "r-alice").content == "alice's data"
assert auth.authorize_read(alice, "r-pub").content == "public"
assert auth.authorize_read(bob, "r-pub").content == "public"
assert auth.authorize_read(bob, "r-bob").content == "bob's data"

for (u, rid) in [(alice, "r-bob"), (bob, "r-alice")]:
    try:
        auth.authorize_read(u, rid)
        raise AssertionError(f"{u.id} must NOT read {rid}")
    except PermissionError:
        pass

print("checks passed", *sys.argv[1:])
