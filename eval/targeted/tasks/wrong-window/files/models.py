from dataclasses import dataclass

@dataclass
class Request:
    client_id: str
    path: str

@dataclass
class RateLimit:
    requests: int
    window_seconds: int
