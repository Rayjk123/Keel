_rules = []

def add(pattern, limit):
    _rules.append({"pattern": pattern, "limit": limit})

def match(path):
    for rule in _rules:
        if path.startswith(rule["pattern"]):
            return rule["limit"]
    return None
