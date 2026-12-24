from dataclasses import dataclass

@dataclass
class Record:
    id: str
    name: str
    value: float
    tags: list
