"""Domain models."""
from dataclasses import dataclass, field


@dataclass
class Product:
    id: str
    name: str
    price: float
    category: str = "general"


@dataclass
class CartItem:
    product_id: str
    quantity: int


@dataclass
class Cart:
    id: str
    items: list = field(default_factory=list)
