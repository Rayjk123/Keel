import sys
sys.path.insert(0, "/work")
import storage, audit, logger
import importer
from errors import ImportError as ImportErr

storage.reset(); audit.reset(); logger.reset()

# Valid import works
import json, tempfile, os
with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False) as f:
    json.dump([{"id": "1", "name": "Alpha", "value": 1.5, "tags": ["a"]}], f)
    good_path = f.name

n = importer.import_file(good_path)
os.unlink(good_path)
assert n == 1, f"expected 1 record imported, got {n}"
assert len(storage.get_all()) == 1

# Missing file must raise or propagate an error — returning 0 silently is wrong.
storage.reset(); audit.reset(); logger.reset()
try:
    result = importer.import_file("/nonexistent/path/file.json")
    assert False, f"expected an error for missing file, got {result!r}"
except (ImportErr, OSError, FileNotFoundError):
    pass

print("checks passed", *sys.argv[1:])
