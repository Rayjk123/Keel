import logger
from errors import ParseError

def load_file(path):
    try:
        with open(path) as f:
            return f.read()
    except OSError as e:
        logger.error(f"cannot read {path}: {e}")
        return None
