import base64, json

def encode(offset): return base64.b64encode(json.dumps({"offset": offset}).encode()).decode()
def decode(token):
    try: return json.loads(base64.b64decode(token))["offset"]
    except Exception: return 0
