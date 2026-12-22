import sys
sys.path.insert(0, "/work")
import re

lines = open("/work/errors.txt").read().rstrip("\n").split("\n")
for line in lines:
    assert re.fullmatch(r"[a-z]+ [1-9]\d*", line), f'{line!r} is not in the form "name count"'
rows = [(name, int(count)) for name, count in (line.split() for line in lines)]
assert rows == sorted(rows, key=lambda row: (-row[1], row[0])), "highest count first, then by name"
log = open("/work/app.log").read().splitlines()
total = sum(line.split()[1] == "ERROR" for line in log if line)
assert sum(count for _, count in rows) == total, f"the counts add up to {sum(c for _, c in rows)}, but {total} lines have the level ERROR"
print("checks passed", *sys.argv[1:])
