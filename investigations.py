"""Explain monthly changes in additive measures with one bounded SQLite grouping."""
import math
import re
import sqlite3

from database import authorize, quote, readonly, translate_error
from planner import numeric_column


def investigate(dataset, options):
    table = next((t for t in dataset.tables if t["name"] == options.get("table")), None)
    if not table:
        raise ValueError("Choose a table from this dataset.")
    columns = {c["name"]: c for c in table["columns"]}
    date, group, measure = (options.get(k) for k in ("date", "group", "measure"))
    if not all(isinstance(k, str) for k in (date, group, measure)) or date not in columns or group not in columns:
        raise ValueError("Choose a date column and a group.")
    if measure and (measure not in columns or not numeric_column(columns[measure])):
        raise ValueError("Choose a numeric measure or count rows.")
    months = [options.get(k) for k in ("before", "after")]
    if not all(isinstance(m, str) and re.fullmatch(r"[0-9]{4}-(0[1-9]|1[0-2])", m) for m in months) or months[0] >= months[1]:
        raise ValueError("Choose two months, with the earlier month first.")
    metric = quote(measure) if measure else "1"
    month = f"strftime('%Y-%m', {quote(date)})"
    sql = (f"SELECT {quote(group)}, {month}, COUNT(*), SUM({metric}), "
           f"COUNT(CASE WHEN typeof({metric}) NOT IN ('integer','real') THEN 1 END) "
           f"FROM {quote(table['name'])} WHERE typeof({quote(date)})='text' AND {month} IN (?, ?) "
           f"GROUP BY 1, 2 LIMIT 401")
    try:
        with readonly(dataset.path) as connection:
            authorize(dataset, connection)
            records = connection.execute(sql, months).fetchall()
    except sqlite3.Error as error:
        translate_error(error)
    groups = {}
    totals = [0, 0]
    counts = [0, 0]
    if len(records) > 400:
        raise ValueError("Choose a broader grouping with fewer categories.")
    for label, period, count, amount, invalid in records:
        if invalid or amount is None:
            raise ValueError("The measure has missing or nonnumeric values in these months. Choose Count rows or clean the column.")
        if isinstance(label, bytes) or len(str(label)) > 200:
            raise ValueError("Choose a grouping with short text or numeric labels.")
        idx = months.index(period)
        totals[idx] += amount
        counts[idx] += count
        groups.setdefault(label, [0, 0])[idx] = amount
    if not all(counts):
        raise ValueError("Both months need matching rows. Check the months and use an ISO date column such as 2026-07-31.")
    def safe(value):
        return math.isfinite(value) and abs(value) <= 2**53 - 1
    change = totals[1] - totals[0]
    drivers = []
    for label, (old, new) in groups.items():
        delta = new - old
        remaining = change - delta
        if not all(map(safe, [old, new, delta, remaining, *totals, change])):
            raise ValueError("These totals exceed the supported numeric range.")
        drivers.append(dict(label=label, before=old, after=new, delta=delta, remaining=remaining))
    drivers.sort(key=lambda d: (-abs(d["delta"]), str(d["label"])))
    return dict(totals=totals, counts=counts, change=change, groups=drivers, sql=sql, months=months)
