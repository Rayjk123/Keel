import middleware

def handle(client_id, path="/api/v1/data"):
    return middleware.process(client_id, path)
