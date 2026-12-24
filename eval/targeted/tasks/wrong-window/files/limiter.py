import counter
import policy

def allow(client_id):
    limit = policy.get_limit(client_id)
    n = counter.count(client_id)
    if n >= limit.requests:
        return False
    counter.increment(client_id)
    return True
