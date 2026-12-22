import sys
sys.path.insert(0, "/work")
from ranges import merge

assert merge([(1, 10), (2, 3), (4, 5)]) == [(1, 10)], merge([(1, 10), (2, 3), (4, 5)])
assert merge([(2, 4), (4, 7)]) == [(2, 7)], "ranges that touch are joined"
given = [(6, 7), (1, 2)]
assert merge(given) == [(1, 2), (6, 7)], merge(given)
assert given == [(6, 7), (1, 2)], "the input must be left unchanged"
print("checks passed", *sys.argv[1:])
