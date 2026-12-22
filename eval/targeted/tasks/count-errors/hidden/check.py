import sys
sys.path.insert(0, "/work")
want = 'billing 13\nauth 10\nmail 10\nsearch 3\n'
got = open("/work/errors.txt").read()
assert got.rstrip("\r\n").splitlines() == want.splitlines(), got
print("checks passed " + sys.argv[1])
