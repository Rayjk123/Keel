"""Bootstrap: register handlers and load seed data."""
import handlers
import events
import catalog
from models import Product


def bootstrap():
    events.reset()
    handlers.register()
    _load_seed()


def _load_seed():
    catalog.add_product(Product(id="p1", name="Widget", price=10.00))
    catalog.add_product(Product(id="p2", name="Gadget", price=25.00))
    catalog.add_product(Product(id="p3", name="Doohickey", price=5.50))
