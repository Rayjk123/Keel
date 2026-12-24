import sys
sys.path.insert(0, "/work")

import storage
import loader
import cart
import catalog

storage.reset()
loader.bootstrap()

cart.add_item("c1", "p1", 2)
cart.add_item("c1", "p2", 1)

first_total = cart.get_total("c1")
assert first_total == 45.0, f"expected $45.00, got ${first_total:.2f}"

catalog.update_price("p1", 15.00)
second_total = cart.get_total("c1")
assert second_total == 55.0, \
    f"total should update to $55.00 after price change, got ${second_total:.2f}"

catalog.update_price("p2", 20.00)
third_total = cart.get_total("c1")
assert third_total == 50.0, \
    f"total should update to $50.00 after second price change, got ${third_total:.2f}"

print("checks passed", *sys.argv[1:])
