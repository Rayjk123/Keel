import db
import sorter
import filters

def fetch(offset, limit):
    items = db.get_items_from(offset, limit)
    items = filters.apply(items)
    return sorter.sort_by_id(items)
