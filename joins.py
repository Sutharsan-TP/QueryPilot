"""Read-only, many-to-one join checks and grouped summaries."""

from database import execute, quote, validate
from planner import numeric_column


def resolve_join(dataset, definition):
    tables = {table["name"]: table for table in dataset.tables}
    left, right = (definition.get(key) for key in ("left", "right"))
    if (not isinstance(left, str) or not isinstance(right, str)
            or left not in tables or right not in tables or left == right):
        raise ValueError("Choose two different tables from the active dataset.")
    left_columns = {col["name"]: col for col in tables[left]["columns"]}
    right_columns = {col["name"]: col for col in tables[right]["columns"]}
    left_key, right_key, group, measure = (definition.get(key) for key in (
        "left_key", "right_key", "group", "measure"))
    if (not all(isinstance(value, str) for value in (left_key, right_key, group, measure))
            or left_key not in left_columns or right_key not in right_columns or group not in right_columns):
        raise ValueError("Choose valid matching columns and a grouping column.")
    if measure and (measure not in left_columns or not numeric_column(left_columns[measure])):
        raise ValueError("Choose a numeric column from the first table to sum.")
    kind = definition.get("kind")
    if kind not in ("left", "inner"):
        raise ValueError("Choose either all first-table rows or matched rows only.")
    left_sql = f"{quote(left)} AS lhs"
    right_sql = f"{quote(right)} AS rhs"
    key_sql = f"lhs.{quote(left_key)}"
    match = f"{key_sql} = rhs.{quote(right_key)}"
    join = "LEFT JOIN" if kind == "left" else "INNER JOIN"
    dimension = f"rhs.{quote(group)}"
    expression = f"SUM(lhs.{quote(measure)})" if measure else "COUNT(*)"
    metric_name = "total" if measure else "row_count"
    sql = (f"SELECT {dimension} AS {quote(group)}, {expression} AS {metric_name}\n"
           f"FROM {left_sql}\n{join} {right_sql} ON {match}\n"
           f"GROUP BY {dimension}\nORDER BY 2 DESC, 1")
    return sql, left_sql, right_sql, key_sql, match


def check_join(dataset, definition, include_examples=False):
    sql, left, right, key, match = resolve_join(dataset, definition)
    # Count actual matches using the same comparison as the joined query.
    # This also catches collisions caused by SQLite's type coercion or collation.
    counts_sql = (
        "SELECT COUNT(*), COUNT(CASE WHEN matches = 0 THEN 1 END), "
        "COUNT(CASE WHEN matches > 1 THEN 1 END), COALESCE(SUM(matches), 0) "
        f"FROM (SELECT (SELECT COUNT(*) FROM {right} WHERE {match}) AS matches FROM {left})"
    )
    validate(dataset, counts_sql)
    total, unmatched, duplicate, joined_rows = execute(dataset, counts_sql)["rows"][0]
    stats = {"total": total, "unmatched": unmatched, "duplicate": duplicate,
             "extra_rows": joined_rows - (total - unmatched)}
    if include_examples and unmatched:
        examples_sql = (f"SELECT {key} AS unmatched_key, COUNT(*) AS rows FROM {left} "
                        f"WHERE NOT EXISTS (SELECT 1 FROM {right} WHERE {match}) "
                        f"GROUP BY {key} ORDER BY 2 DESC, 1 LIMIT 10")
        validate(dataset, examples_sql)
        stats["examples"] = execute(dataset, examples_sql)
    return sql, stats
