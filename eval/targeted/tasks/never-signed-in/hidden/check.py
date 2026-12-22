import sys
sys.path.insert(0, "/work")
want = 'ben\nEli\nfay\njo\nleo\n'
got = open("/work/never.txt").read()
assert got.strip().splitlines() == want.splitlines(), got
print("checks passed " + sys.argv[1])
