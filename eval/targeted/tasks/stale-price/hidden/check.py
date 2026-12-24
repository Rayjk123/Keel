import sys
sys.path.insert(0, "/work")
import storage
import cache
import catalog
import events
import cart
import handlers
import pricing

storage.reset(); cache.reset()
handlers.register()

catalog.add_product("p1", "Widget", price=10.0)
cart.add_to_cart("cart1", "p1", quantity=3)
t1 = cart.get_total("cart1")
assert t1 == 30.0, f"initial total wrong: {t1}"

catalog.update_price("p1", 15.0)
events.emit("price_updated", {"product_id": "p1", "new_price": 15.0})
t2 = cart.get_total("cart1")
assert t2 == 45.0, f"total after price update: expected 45.0, got {t2}"

catalog.update_price("p1", 20.0)
events.emit("price_updated", {"product_id": "p1", "new_price": 20.0})
t3 = cart.get_total("cart1")
assert t3 == 60.0, f"total after second price update: expected 60.0, got {t3}"

print("checks passed", *sys.argv[1:])
