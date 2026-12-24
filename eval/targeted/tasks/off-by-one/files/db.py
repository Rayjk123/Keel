_items = []

def seed(n):
    global _items
    from models import Item
    _items = [Item(id=i, name=f"item_{i}", value=float(i) * 1.1) for i in range(1, n+1)]

def get_items_from(offset, limit):
    return _items[offset:offset + limit]

def count():
    return len(_items)

def reset():
    global _items
    _items = []
