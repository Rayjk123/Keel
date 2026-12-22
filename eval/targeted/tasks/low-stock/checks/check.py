import sys
sys.path.insert(0, "/work")
import csv

known = {row["item"] for row in csv.DictReader(open("/work/stock.csv"))}
rows = list(csv.reader(open("/work/low.csv")))
assert rows, "low.csv is empty"
for row in rows:
    assert len(row) == 2 and row[0] in known and row[1].isdigit() and int(row[1]) > 0, f"{row} is not a known item and a number above zero"
assert rows == sorted(rows, key=lambda row: (-int(row[1]), row[0])), "largest number first, then by name"
print("checks passed", *sys.argv[1:])
