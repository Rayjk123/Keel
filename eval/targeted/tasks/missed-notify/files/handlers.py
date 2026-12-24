import channels
import store
import logger

def deliver(event, subscriber):
    channels.send(subscriber.channel, {"event_id": event.id, "topic": event.topic, "payload": event.payload})
    store.log_notification(event.id, subscriber.id)
    logger.log(f"delivered {event.id} to {subscriber.id}")
