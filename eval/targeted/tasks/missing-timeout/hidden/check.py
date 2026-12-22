import sys
sys.path.insert(0, "/work")
import copy
import settings
from app import describe
start = copy.deepcopy(settings.DEFAULTS)
assert describe({"network": {"host": "example.com"}}) == "example.com with a 30 second timeout"
assert describe({}) == "localhost with a 30 second timeout", "a call affected the next"
assert describe({"network": {"timeout": 5}}) == "localhost with a 5 second timeout"
one = settings.load({})
one["limits"]["jobs"] = 99
assert settings.load({})["limits"]["jobs"] == 4, "a call affected the next"
assert settings.DEFAULTS == start
assert settings.load({"network": {"retry": {"wait": 5}}})["network"] == {"host": "localhost", "timeout": 30, "retry": {"count": 3, "wait": 5}}
assert settings.load({}) == start, "a call affected the next"
assert settings.load({"name": "x", "extra": 1}) == {**start, "name": "x", "extra": 1}
assert settings.load({"network": {"proxy": {"port": 1}}})["network"] == {**start["network"], "proxy": {"port": 1}}
print("checks passed " + sys.argv[1])
