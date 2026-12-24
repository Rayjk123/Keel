import loader
import pipeline
import logger
from errors import ImportError as ImportErr

def import_file(path):
    content = loader.load_file(path)
    if content is None:
        raise ImportErr(f"could not read file: {path}")
    return pipeline.run(content, source=path)
