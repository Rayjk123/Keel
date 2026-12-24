from dataclasses import dataclass

@dataclass
class User:
    id: str
    name: str
    role: str = "user"

@dataclass
class Resource:
    id: str
    owner_id: str
    content: str
    visibility: str = "private"
