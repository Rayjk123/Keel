import loader
import pipeline
import logger
from errors import ImportError as ImportErr

def import_file(path):
    # Wrong: raises, but only for truly missing files; unreadable files still silently return 0
    content = loader.load_file(path)
    if content is None:
        import os
        if not os.path.exists(path):
            raise ImportErr(f"file not found: {path}")
        return 0  # still silent for permission errors
    return pipeline.run(content, source=path)
