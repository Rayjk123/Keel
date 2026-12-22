import client
from settings import load


def describe(given):
    settings = load(given)
    return client.connect(settings)


if __name__ == "__main__":
    print(describe({"network": {"host": "example.com"}}))
