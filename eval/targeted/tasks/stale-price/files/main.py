"""Entry point: set up the system and demonstrate cart totals."""
import sys
sys.path.insert(0, "/work")

import storage
import loader
import cart
import catalog
import utils


def main():
    storage.reset()
    loader.bootstrap()

    cart.add_item("cart1", "p1", 2)   # 2 × $10.00 = $20.00
    cart.add_item("cart1", "p2", 1)   # 1 × $25.00 = $25.00
    total = cart.get_total("cart1")
    print(utils.summarize_cart("cart1", total))  # $45.00

    catalog.update_price("p1", 15.00)
    total = cart.get_total("cart1")
    print(utils.summarize_cart("cart1", total))  # should be $55.00


if __name__ == "__main__":
    main()
