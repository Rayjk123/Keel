import loader
import pipeline
import logger

def import_file(path):
    # BUG: if loader.load_file returns None (file missing/unreadable),
    # pipeline.run is never called but the caller gets None instead of an error.
    content = loader.load_file(path)
    if content is None:
        logger.warn(f"skipping {path}: could not read file")
        return 0  # BUG: returns 0 silently instead of raising
    return pipeline.run(content, source=path)
