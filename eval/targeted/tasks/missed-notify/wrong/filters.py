def matches_topic(event, subscriber):
    # Wrong: checks if prefix is anywhere in the topic instead of prefix match
    return subscriber.topic_prefix in event.topic
