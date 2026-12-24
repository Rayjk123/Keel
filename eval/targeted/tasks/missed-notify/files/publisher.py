import queue
import router
import handlers

def publish(event):
    queue.enqueue(event)

def flush():
    for event in queue.drain():
        for sub in router.route(event):
            handlers.deliver(event, sub)
