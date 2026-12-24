from models import Record
from errors import TransformError

def to_record(d):
    try:
        return Record(
            id=str(d["id"]),
            name=str(d["name"]),
            value=float(d["value"]),
            tags=list(d.get("tags", [])),
        )
    except (KeyError, TypeError, ValueError) as e:
        raise TransformError(f"cannot build record: {e}") from e
