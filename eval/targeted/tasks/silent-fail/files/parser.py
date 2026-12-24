import json
from errors import ParseError

def parse(raw):
    try:
        data = json.loads(raw)
        if not isinstance(data, list):
            raise ParseError("top-level must be a list")
        return data
    except json.JSONDecodeError as e:
        raise ParseError(f"invalid JSON: {e}") from e
