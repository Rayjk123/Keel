def serialize_item(item):
    return {"id": item.id, "name": item.name, "value": item.value}

def serialize_page(page):
    return {
        "items": [serialize_item(i) for i in page["items"]],
        "next": page["next"],
        "total": page["total"],
    }
