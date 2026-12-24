import store
from models import Subscriber

def register(sid, topic_prefix, channel):
    s = Subscriber(id=sid, topic_prefix=topic_prefix, channel=channel)
    store.add_subscriber(s)
    return s
