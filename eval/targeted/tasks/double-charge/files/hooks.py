import orders
import queue
import audit

def on_payment_webhook(order_id):
    queue.enqueue(order_id)

def process_queue():
    for order_id in queue.drain():
        try:
            orders.fulfill(order_id)
        except Exception as e:
            audit.record("fulfill.error", {"order_id": order_id, "error": str(e)})
