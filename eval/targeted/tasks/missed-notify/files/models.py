from dataclasses import dataclass, field

@dataclass
class Event:
    id: str
    topic: str
    payload: dict = field(default_factory=dict)

@dataclass
class Subscriber:
    id: str
    topic_prefix: str
    channel: str
