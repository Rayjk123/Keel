def matches_topic(event, subscriber):
    return event.topic.startswith(subscriber.topic_prefix)
