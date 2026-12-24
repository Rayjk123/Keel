import parser
import validator
import transform
import storage
import audit
import logger
from errors import ImportError as ImportErr

def run(raw, source="unknown"):
    records = parser.parse(raw)
    imported = 0
    for d in records:
        try:
            validator.validate(d)
            r = transform.to_record(d)
            storage.save(r)
            imported += 1
        except ImportErr as e:
            logger.warn(f"skipping record from {source}: {e}")
    audit.record({"source": source, "imported": imported, "total": len(records)})
    return imported
