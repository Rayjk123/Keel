import api, session, tokens

def login(user_id):
    acc = tokens.issue_access(user_id)
    ref = tokens.issue_refresh(user_id)
    session.save(user_id, acc, ref)
    return {"user_id": user_id}

def request(user_id, endpoint):
    return api.call(user_id, endpoint)
