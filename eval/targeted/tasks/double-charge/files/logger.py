import sys
_lines = []
def log(msg):
    _lines.append(msg)
def get_lines(): return list(_lines)
def reset(): _lines.clear()
