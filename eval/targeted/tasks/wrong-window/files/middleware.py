import limiter
import logger

def process(client_id, path):
    allowed = limiter.allow(client_id)
    if not allowed:
        logger.log(f"rate limited: {client_id} on {path}")
    return allowed
