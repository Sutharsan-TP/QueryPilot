"""Add a source-row predicate to a simple, single-table SQLite SELECT."""

import re

from database import quote

TOKEN = re.compile(r"""'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\n]*|/\*.*?\*/|[A-Za-z_][\w$]*|[();`\[\]'"]""", re.S)
TABLE = re.compile(r'(?:"(?:""|[^"])*"|[A-Za-z_][\w$]*)')
SUFFIX = {"GROUP", "ORDER", "LIMIT"}


def filtered_sql(dataset, sql, column, value):
    if not isinstance(column, str) or not isinstance(value, str) or len(value) > 600 or "\x00" in value:
        raise ValueError("Choose a column and enter a filter value of up to 600 characters.")
    sql = sql.strip().removesuffix(";").rstrip()
    depth, words = 0, {}
    for match in TOKEN.finditer(sql):
        token = match[0]
        word = token.upper()
        if token.startswith(("--", "/*")) or token in {";", "'", '"', "`", "[", "]"}:
            raise ValueError("Follow-ups support simple single-table queries without SQL comments.")
        if token == "(":
            depth += 1
        elif token == ")":
            depth -= 1
        elif word in {"UNION", "INTERSECT", "EXCEPT", "JOIN", "HAVING", "WINDOW"} or (depth and word == "SELECT"):
            raise ValueError("Follow-ups support single-table queries without joins or subqueries.")
        elif depth == 0 and word in {"FROM", "WHERE"} | SUFFIX:
            words[word] = match
    if "FROM" not in words:
        raise ValueError("The query must read from a table.")
    tail = min((words[key].start() for key in SUFFIX if key in words), default=len(sql))
    where = words.get("WHERE")
    table_expr = sql[words["FROM"].end():where.start() if where else tail].strip()
    if not TABLE.fullmatch(table_expr):
        raise ValueError("Follow-ups support a single source table without an alias.")
    table_name = table_expr[1:-1].replace('""', '"') if table_expr.startswith('"') else table_expr
    table = next((item for item in dataset.tables if item["name"].casefold() == table_name.casefold()), None)
    if not table or not any(item["name"] == column for item in table["columns"]):
        raise ValueError("Choose a column from the query's source table.")
    literal = "'" + value.replace("'", "''") + "'"
    predicate = f"{quote(column)} = {literal}"
    if where:
        existing = sql[where.end():tail].strip()
        return f"{sql[:where.start()].rstrip()}\nWHERE ({existing}) AND {predicate}\n{sql[tail:]}"
    return f"{sql[:tail].rstrip()}\nWHERE {predicate}\n{sql[tail:]}"
