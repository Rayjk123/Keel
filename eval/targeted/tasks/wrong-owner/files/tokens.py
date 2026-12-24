import store
def validate(token):
    uid = token.replace("tok_", "")
    return store.get_user(uid)
