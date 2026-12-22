import csv


def read_rows(path):
    """Return each data row of a CSV file as a dict, using the first line as names."""
    with open(path, newline="") as file:
        return list(csv.DictReader(file))
