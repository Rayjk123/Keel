import sys
_log = []
def info(msg): _log.append(("INFO", msg))
def warn(msg): _log.append(("WARN", msg))
def error(msg): _log.append(("ERROR", msg))
def get(): return list(_log)
def reset(): _log.clear()
