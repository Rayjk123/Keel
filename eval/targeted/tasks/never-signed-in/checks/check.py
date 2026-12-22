import sys
sys.path.insert(0, "/work")
users = open("/work/users.txt").read().split()
names = open("/work/never.txt").read().split()
assert names, "never.txt is empty"
for name in names:
    assert name in users, f"{name} is not spelled as in users.txt"
assert names == sorted(names, key=str.lower), "sorted by name, ignoring case"
print("checks passed", *sys.argv[1:])
