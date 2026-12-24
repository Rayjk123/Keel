import hooks

def handle_payment_webhook(order_id):
    hooks.on_payment_webhook(order_id)
    hooks.process_queue()
    return {"status": "ok"}
