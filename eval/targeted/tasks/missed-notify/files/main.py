import sys
sys.path.insert(0, "/work")

import store
import channels
import subscribers
import events
import publisher

def main():
    store.reset()
    channels.reset()
    subscribers.register("s1", "user.", "email")
    subscribers.register("s2", "order.", "webhook")
    
    events.emit("user.created", {"name": "Alice"})
    events.emit("order.placed", {"amount": 50})
    publisher.flush()
    
    for n in channels.get_sent():
        print(n)

if __name__ == "__main__":
    main()
