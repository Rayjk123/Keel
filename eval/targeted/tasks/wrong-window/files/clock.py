_time = 0.0

def now(): return _time
def advance(seconds): 
    global _time
    _time += seconds
def reset(): 
    global _time
    _time = 0.0
