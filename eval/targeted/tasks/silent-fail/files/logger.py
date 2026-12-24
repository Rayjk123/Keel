import sys
_log = []
def warn(msg): _log.append(("WARN", msg)); print("WARN:", msg, file=sys.stderr)
def error(msg): _log.append(("ERROR", msg)); print("ERROR:", msg, file=sys.stderr)
def info(msg): _log.append(("INFO", msg))
def get(): return list(_log)
def reset(): _log.clear()
