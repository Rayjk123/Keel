import sys
sys.path.insert(0, "/work")
from app import describe
from settings import load

assert describe({"network": {"host": "example.com"}}) == "example.com with a 30 second timeout"
got = describe({})
assert got == "localhost with a 30 second timeout", "one call affected the next: " + got
got = load({"network": {"retry": {"count": 9}}})["network"]
assert got == {"host": "localhost", "timeout": 30, "retry": {"count": 9, "wait": 1}}, got
load({})["network"]["host"] = "changed"
assert load({})["network"]["host"] == "localhost", "one call affected the next"
print("checks passed", *sys.argv[1:])
