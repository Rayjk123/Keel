from models import Event
import publisher

_counter = 0

def emit(topic, payload=None):
    global _counter
    _counter += 1
    e = Event(id=f"evt_{_counter}", topic=topic, payload=payload or {})
    publisher.publish(e)
    return e
