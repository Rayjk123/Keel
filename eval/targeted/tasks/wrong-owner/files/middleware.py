import tokens
import session

def process_request(token, action):
    user = tokens.validate(token)
    if not user:
        return None, "unauthorized"
    session.set_user(user.id)
    return user, None
