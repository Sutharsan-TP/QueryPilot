"""Build read-only SQL for user-defined metrics."""

from database import quote
from planner import candidate, numeric_column


def metric_plan(dataset, definition):
    table = next((table for table in dataset.tables if table["name"] == definition.get("table")), None)
    operation = definition.get("operation")
    if not table or operation not in ("count", "sum", "average", "difference"):
        return {"status": "unsupported", "plan": "Choose an available table and metric calculation."}
    columns = {column["name"]: column for column in table["columns"]}
    if operation == "count":
        expression = "COUNT(*)"
    else:
        measure = definition.get("measure")
        subtract = definition.get("subtract")
        required = (measure, subtract) if operation == "difference" else (measure,)
        if any(not isinstance(name, str) or name not in columns or not numeric_column(columns[name])
               for name in required):
            return {"status": "unsupported", "plan": "Choose numeric columns that exist in the selected table."}
        if operation == "difference":
            expression = f"SUM({quote(measure)} - {quote(subtract)})"
        else:
            function = {"sum": "SUM", "average": "AVG"}[operation]
            expression = f"{function}({quote(measure)})"
    group = definition.get("group")
    if group and (not isinstance(group, str) or group not in columns):
        return {"status": "unsupported", "plan": "Choose an available grouping column."}
    dimension = f"{quote(group)}, " if group else ""
    grouping = f"\nGROUP BY {quote(group)} ORDER BY 2 DESC, 1" if group else ""
    return candidate(f"Calculate {expression} on {table['name']}.",
                     f"SELECT {dimension}{expression} AS metric_value\nFROM {quote(table['name'])}{grouping}")
