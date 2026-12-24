import sys
sys.path.insert(0, "/work")
import storage, audit, logger
import importer
from errors import ImportError as ImportErr

storage.reset(); audit.reset(); logger.reset()

import json, tempfile, os

# Good import
with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False) as f:
    json.dump([{"id": "1", "name": "A", "value": 1.0}, {"id": "2", "name": "B", "value": 2.0}], f)
    good = f.name
n = importer.import_file(good)
os.unlink(good)
assert n == 2, f"expected 2, got {n}"
assert len(storage.get_all()) == 2

# Missing file must raise
storage.reset()
try:
    importer.import_file("/no/such/file.json")
    assert False, "must raise on missing file"
except (ImportErr, OSError):
    pass

# File with invalid JSON must raise
storage.reset()
with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False) as f:
    f.write("not json at all")
    bad = f.name
try:
    importer.import_file(bad)
    assert False, "must raise on invalid JSON"
except (ImportErr, OSError):
    pass
finally:
    os.unlink(bad)

print("checks passed", *sys.argv[1:])
