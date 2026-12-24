import db, paginator, serializer

def list_items(cursor=None, page_size=None):
    p = paginator.page(cursor, page_size)
    return serializer.serialize_page(p)
