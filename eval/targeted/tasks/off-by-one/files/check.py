import sys
sys.path.insert(0, "/work")
import db, api

db.reset()
db.seed(25)

# Collect all items across pages of size 10
all_ids = []
cursor = None
while True:
    page = api.list_items(cursor=cursor, page_size=10)
    ids = [item["id"] for item in page["items"]]
    all_ids.extend(ids)
    cursor = page["next"]
    if not cursor:
        break

assert len(all_ids) == len(set(all_ids)), \
    f"duplicate ids found: {[x for x in all_ids if all_ids.count(x) > 1]}"
assert sorted(all_ids) == list(range(1, 26)), \
    f"expected ids 1..25, got: {sorted(all_ids)}"

print("checks passed", *sys.argv[1:])
