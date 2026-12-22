import sys

from reader import read_rows
from totals import by_city


def report(path):
    totals = by_city(read_rows(path))
    return "\n".join(f"{city}: {totals[city]:.2f}" for city in sorted(totals))


if __name__ == "__main__":
    print(report(sys.argv[1]))
