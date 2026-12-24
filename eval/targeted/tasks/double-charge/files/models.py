from dataclasses import dataclass

@dataclass
class Order:
    id: str
    amount: float
    status: str = "pending"

@dataclass
class Charge:
    id: str
    order_id: str
    amount: float
    status: str = "pending"
