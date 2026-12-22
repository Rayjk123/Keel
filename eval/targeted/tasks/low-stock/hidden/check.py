import csv
import sys
sys.path.insert(0, "/work")
want = 'gasket,11\nflange,5\npipe,5\nanchor,2\nvalve,1\n'
got = open("/work/low.csv").read()
assert list(csv.reader(got.rstrip("\r\n").splitlines())) == list(csv.reader(want.splitlines())), got
print("checks passed " + sys.argv[1])
