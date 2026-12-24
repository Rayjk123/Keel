import sys
sys.path.insert(0, "/work")
import db, api

db.reset()
db.seed(30)

for page_size in [5, 7, 10]:
    all_ids = []
    cursor = None
    iterations = 0
    while True:
        page = api.list_items(cursor=cursor, page_size=page_size)
        ids = [item["id"] for item in page["items"]]
        all_ids.extend(ids)
        cursor = page["next"]
        iterations += 1
        if not cursor or iterations > 50:
            break
    assert len(all_ids) == len(set(all_ids)), \
        f"page_size={page_size}: duplicates: {[x for x in all_ids if all_ids.count(x) > 1]}"
    assert set(all_ids) == set(range(1, 31)), \
        f"page_size={page_size}: missing ids: {set(range(1,31)) - set(all_ids)}"

print("checks passed", *sys.argv[1:])
