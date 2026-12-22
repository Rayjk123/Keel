def read_rows(path):
    """Return each data row of a CSV file as a dict, using the first line as names."""
    with open(path) as file:
        lines = file.read().split("\n")
    names = lines[0].split(",")
    return [dict(zip(names, line.split(","))) for line in lines[1:] if line]
