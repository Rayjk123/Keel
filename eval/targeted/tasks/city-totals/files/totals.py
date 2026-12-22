def by_city(rows):
    totals = {}
    for row in rows:
        totals[row["city"]] = totals.get(row["city"], 0) + float(row["amount"])
    return totals
