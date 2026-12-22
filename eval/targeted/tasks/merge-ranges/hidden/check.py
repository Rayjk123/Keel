import sys
sys.path.insert(0, "/work")
from ranges import merge, total
assert merge([(1, 10), (2, 3), (4, 5)]) == [(1, 10)]
assert merge([(1, 3), (3, 5)]) == [(1, 5)]
assert merge([(5, 6), (1, 2)]) == [(1, 2), (5, 6)]
assert merge([]) == []
given = [(8, 9), (1, 4), (2, 6)]
assert merge(given) == [(1, 6), (8, 9)]
assert given == [(8, 9), (1, 4), (2, 6)], "input changed"
pairs = [[1, 4], [2, 6]]
assert merge(pairs) == [(1, 6)]
assert pairs == [[1, 4], [2, 6]], "input changed"
assert merge([[1, 2], [4, 5]]) == [(1, 2), (4, 5)]
assert merge(((3, 4), (1, 2))) == [(1, 2), (3, 4)]
assert merge([(1, 2), (2.2, 4)]) == [(1, 2), (2.2, 4)]
assert merge([(1, 2.5), (2.2, 4)]) == [(1, 4)]
assert total([(1, 10), (2, 3)]) == 9
print("checks passed " + sys.argv[1])
