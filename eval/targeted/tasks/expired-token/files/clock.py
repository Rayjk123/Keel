_time = 1000.0
def now(): return _time
def advance(s):
    global _time
    _time += s
def reset():
    global _time
    _time = 1000.0
