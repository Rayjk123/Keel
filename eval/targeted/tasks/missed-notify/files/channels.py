_sent = []
def send(channel, payload): _sent.append({"channel": channel, "payload": payload})
def get_sent(): return list(_sent)
def reset(): _sent.clear()
