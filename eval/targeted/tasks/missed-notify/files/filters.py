def matches_topic(event, subscriber):
    # BUG: exact match instead of prefix match
    return event.topic == subscriber.topic_prefix
