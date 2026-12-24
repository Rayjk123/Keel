from config import REQUIRED_FIELDS
FIELD_TYPES = {"id": str, "name": str, "value": float, "tags": list}
def required_fields():
    return list(REQUIRED_FIELDS)
