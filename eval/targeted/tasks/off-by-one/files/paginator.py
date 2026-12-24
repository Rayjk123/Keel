import query
import cursor
import db
from config import DEFAULT_PAGE_SIZE

def page(token=None, size=None):
    size = int(size) if size else DEFAULT_PAGE_SIZE
    offset = cursor.decode(token) if token else 0
    items = query.fetch(offset, size)
    total = db.count()
    next_offset = offset + size - 1  # BUG: should be offset + size
    has_more = next_offset < total
    return {
        "items": items,
        "next": cursor.encode(next_offset) if has_more else None,
        "total": total,
    }
