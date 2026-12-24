import query
import cursor
import db
from config import DEFAULT_PAGE_SIZE

def page(token=None, size=None):
    size = int(size) if size else DEFAULT_PAGE_SIZE
    offset = cursor.decode(token) if token else 0
    # Wrong: fetches size+1 to peek ahead, but returns all size+1 items
    items = query.fetch(offset, size + 1)
    has_more = len(items) > size
    if has_more:
        items = items[:size]
    total = db.count()
    next_offset = offset + size
    return {
        "items": items,
        "next": cursor.encode(next_offset) if has_more else None,
        "total": total,
    }
