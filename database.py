"""Dataset ingestion and the read-only SQLite tool."""

import csv
import io
import json
import math
import re
import sqlite3
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from time import monotonic

MAX_UPLOAD = 12 * 1024 * 1024
MAX_ROWS = 500
MAX_OUTPUT = 512 * 1024
QUERY_SECONDS = 2
MAX_CSV_ROWS = 100_000
SAFE_FUNCTIONS = frozenset("""
    abs avg coalesce count date datetime glob ifnull instr julianday length like
    lower ltrim max min nullif replace round rtrim strftime substr substring sum
    time total trim typeof unixepoch upper
""".split())


@dataclass
class Dataset:
    name: str
    path: Path
    tables: list[dict]
    warnings: list[str] = field(default_factory=list)
    sample: bool = False
    single_csv: bool = False

    def metadata(self):
        return {"name": self.name, "tables": self.tables, "warnings": self.warnings,
                "sample": self.sample, "single_csv": self.single_csv, "id": self.path.stem}


class PolicyError(Exception):
    pass


class QueryError(Exception):
    def __init__(self, message, recoverable=False):
        super().__init__(message)
        self.recoverable = recoverable


def quote(identifier):
    return '"' + identifier.replace('"', '""') + '"'


@contextmanager
def readonly(path):
    connection = sqlite3.connect(path.resolve().as_uri() + "?mode=ro&immutable=1",
                                 uri=True, cached_statements=0)
    try:
        connection.execute("PRAGMA trusted_schema=OFF")
        connection.execute("PRAGMA query_only=ON")
        connection.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 1_048_576)
        connection.setlimit(sqlite3.SQLITE_LIMIT_SQL_LENGTH, 16_384)
        connection.setlimit(sqlite3.SQLITE_LIMIT_COLUMN, 150)
        deadline = monotonic() + QUERY_SECONDS
        connection.set_progress_handler(lambda: monotonic() >= deadline, 1000)
        yield connection
    finally:
        connection.close()


def bounded_value(value):
    if isinstance(value, bytes):
        return f"[BLOB, {len(value)} bytes]"
    if isinstance(value, str) and len(value) > 2048:
        return value[:2048] + "…"
    if isinstance(value, float) and not math.isfinite(value):
        return str(value)
    if isinstance(value, int) and abs(value) > 2**53 - 1:
        return str(value)
    return value


def inspect(path, counts=None, originals=None):
    counts = counts or {}
    originals = originals or {}
    tables = []
    with readonly(path) as connection:
        for namespace, name, kind, _, _, _ in connection.execute("PRAGMA main.table_list"):
            if namespace != "main" or kind != "table" or name.casefold().startswith("sqlite_"):
                continue
            columns = [
                {"name": column, "type": datatype[:80] or "ANY",
                 "original": originals.get(name, {}).get(column, column)}
                for _, column, datatype, _, _, _, hidden in
                connection.execute(f"PRAGMA main.table_xinfo({quote(name)})")
                if not hidden
            ]
            if columns:
                tables.append({"name": name, "columns": columns, "count": counts.get(name)})
            if len(tables) > 30:
                raise ValueError("Use a SQLite database with at most 30 ordinary tables.")
    if not tables:
        raise ValueError("The dataset has no supported tables with visible columns.")
    return sorted(tables, key=lambda table: table["name"])


def normalize(name):
    cleaned = re.sub(r"[^\w]+", "_", name.strip(), flags=re.ASCII).strip("_").lower()
    if not cleaned or cleaned[0].isdigit() or cleaned.startswith("sqlite_"):
        cleaned = f"field_{cleaned}"
    return cleaned[:64]


def number_type(values):
    if not values or all(value == "" for value in values):
        return "TEXT"
    integer = r"-?(?:0|[1-9][0-9]{0,18})"
    if all(not value or (re.fullmatch(integer, value) and
                         -(2**63) <= int(value) < 2**63) for value in values):
        return "INTEGER"
    decimal = r"-?(?:0|[1-9][0-9]{0,14})(?:\.[0-9]{1,10})?"
    if all(not value or re.fullmatch(decimal, value) for value in values):
        return "REAL"
    return "TEXT"


def open_csv(content):
    reader = csv.reader(io.StringIO(content.decode("utf-8-sig"), newline=""), strict=True)
    headers = next(reader, [])
    if (not headers or len(headers) > 100
            or any(not name.strip() or "\x00" in name or len(name) > 200 for name in headers)):
        raise ValueError("Every CSV needs 1–100 non-empty headers of at most 200 characters.")
    if len(set(headers)) != len(headers):
        raise ValueError("The CSV contains duplicate headers.")
    return headers, reader


def preset_columns(headers, mapping):
    if not isinstance(mapping, list) or not 1 <= len(mapping) <= 100:
        raise ValueError("The preset needs between 1 and 100 column mappings.")
    by_source = {}
    for item in mapping:
        if not isinstance(item, dict):
            raise ValueError("Invalid column mapping.")
        source, target, datatype = (item.get(key) for key in ("source", "target", "type"))
        if not isinstance(source, str) or source not in headers:
            raise ValueError(f"Choose an incoming header for {str(target)[:64]}.")
        if (source in by_source or not isinstance(target, str)
                or not re.fullmatch(r"[a-z_][a-z_0-9]{0,63}", target)
                or datatype not in ("INTEGER", "REAL", "TEXT")):
            raise ValueError("Each preset column needs a unique source and a valid column name and type.")
        by_source[source] = (target, datatype)
    return [by_source.get(header, (normalize(header), None)) for header in headers]


def ingest(path, files, table_name=None, mapping=None, trim=False):
    if not files or len(files) > 8:
        raise ValueError("Choose one SQLite file or up to eight CSV files.")
    if sum(len(content) for _, content in files) > MAX_UPLOAD:
        raise ValueError("The combined upload must be 12 MB or less.")
    for name, _ in files:
        if not name or len(name) > 200 or re.search(r"[/\\:\x00-\x1f]", name):
            raise ValueError("Use a plain filename with a supported extension.")
    extensions = {Path(name).suffix.lower() for name, _ in files}
    workbook = len(files) == 1 and extensions == {".xlsx"}
    workbook_name = files[0][0] if workbook else None
    if workbook:
        from excel_import import workbook_csv
        files = workbook_csv(files[0][1], MAX_UPLOAD, MAX_CSV_ROWS)
        extensions = {".csv"}
    if mapping is not None and (table_name is None or extensions != {".csv"} or len(files) != 1):
        raise ValueError("A CSV preset requires one CSV and a table name.")
    if table_name is not None and (extensions != {".csv"} or len(files) != 1
                                   or not re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]{0,63}", table_name)):
        raise ValueError("A custom table name requires one CSV and up to 64 letters, digits, or underscores.")
    if len(files) == 1 and extensions <= {".db", ".sqlite", ".sqlite3"}:
        name, content = files[0]
        if not content.startswith(b"SQLite format 3\x00"):
            raise ValueError("This file does not contain a SQLite database.")
        path.write_bytes(content)
        return Dataset(name, path, inspect(path))
    if extensions != {".csv"}:
        raise ValueError("Choose one SQLite database or a group of CSV files.")

    names, counts, originals, warnings = set(), {}, {}, []
    connection = sqlite3.connect(path)
    try:
        with connection:
            for filename, content in files:
                table = normalize(table_name or Path(filename).stem)
                if table in names:
                    raise ValueError("CSV filenames must map to unique table names.")
                names.add(table)
                headers, reader = open_csv(content)
                specifications = (preset_columns(headers, mapping) if mapping is not None
                                  else [(normalize(header), None) for header in headers])
                columns = [column for column, _ in specifications]
                if len(set(columns)) != len(columns):
                    raise ValueError(f"{filename} contains duplicate or conflicting headers.")
                records = []
                for row_number, row in enumerate(reader, 2):
                    if len(row) != len(columns):
                        raise ValueError(f"{filename} has the wrong number of fields on row {row_number}.")
                    if len(records) >= MAX_CSV_ROWS:
                        raise ValueError("Each CSV must contain at most 100,000 data rows.")
                    records.append([value.strip() for value in row] if trim else row)
                if not records:
                    warnings.append(f"{filename} has headers and zero data rows.")
                nulls = sum(value == "" for row in records for value in row)
                if nulls:
                    warnings.append(f"{filename} imported {nulls:,} empty fields as SQL NULL.")
                types = []
                for index, (column, expected) in enumerate(specifications):
                    values = [row[index] for row in records]
                    inferred = number_type(values)
                    if (expected in ("INTEGER", "REAL") and any(values) and inferred != expected
                            and not (expected == "REAL" and inferred == "INTEGER")):
                        raise ValueError(f"Column {column} expects {expected}, but the new CSV contains incompatible values.")
                    types.append(expected or inferred)
                declaration = ", ".join(f"{quote(column)} {datatype}"
                                        for column, datatype in zip(columns, types))
                connection.execute(f"CREATE TABLE {quote(table)} ({declaration})")
                placeholders = ", ".join("?" for _ in columns)
                connection.executemany(f"INSERT INTO {quote(table)} VALUES ({placeholders})",
                                       ([value if value != "" else None for value in row] for row in records))
                counts[table] = len(records)
                originals[table] = dict(zip(columns, headers))
    finally:
        connection.close()
    label = files[0][0] if len(files) == 1 else f"{len(files)} CSV files"
    return Dataset(workbook_name or label, path, inspect(path, counts, originals), warnings, single_csv=len(files) == 1 and not workbook)


def authorize(dataset, connection, reads=None):
    tables = {table["name"]: {col["name"] for col in table["columns"]}
              for table in dataset.tables}

    def authorizer(action, first, second, database, source):
        if source is not None:
            return sqlite3.SQLITE_DENY
        if action == sqlite3.SQLITE_SELECT:
            return sqlite3.SQLITE_OK
        if action == sqlite3.SQLITE_FUNCTION and (second or "").lower() in SAFE_FUNCTIONS:
            return sqlite3.SQLITE_OK
        if action == sqlite3.SQLITE_READ and database in ("main", None) and first in tables:
            if not second or second in tables[first]:
                if reads is not None:
                    reads.add((first, second or ""))
                return sqlite3.SQLITE_OK
        return sqlite3.SQLITE_DENY

    connection.set_authorizer(authorizer)


def translate_error(error):
    message = str(error)
    if getattr(error, "sqlite_errorcode", None) == sqlite3.SQLITE_AUTH or (
            "prohibited" in message or "not authorized" in message):
        raise PolicyError("SQLite denied a function, schema object, or operation outside the read-only policy.") from error
    if "one statement at a time" in message:
        raise PolicyError("Only one SQL statement is allowed.") from error
    if "interrupted" in message:
        raise QueryError("The query exceeded the database time limit.") from error
    if re.match(r"no such (column|table):|ambiguous column name:|near .*syntax error|incomplete input", message):
        raise QueryError(message[:180], recoverable=True) from error
    raise QueryError("SQLite could not process the query under the configured limits.") from error


def validate(dataset, sql, parameters=()):
    # The prefix check narrows the supported surface. SQLite parses and binds the
    # entire statement under the authorizer before any query runs.
    if (not isinstance(sql, str) or len(sql.encode("utf-8")) > 12_000 or
            "\x00" in sql or not re.match(r"\s*SELECT\b", sql, re.I)):
        raise PolicyError("Provide one read-only SELECT query.")
    reads = set()
    try:
        with readonly(dataset.path) as connection:
            authorize(dataset, connection, reads)
            with_cursor = connection.execute("EXPLAIN " + sql, parameters)
            with_cursor.close()
    except sqlite3.Error as error:
        translate_error(error)
    types = {table["name"]: {column["name"]: column["type"] for column in table["columns"]}
             for table in dataset.tables}
    return [[table, column, types[table].get(column, "")] for table, column in sorted(reads)]


def execute(dataset, validated_sql, parameters=()):
    rows, size, truncated = [], 0, False
    try:
        with readonly(dataset.path) as connection:
            authorize(dataset, connection)
            cursor = connection.execute(validated_sql, parameters)
            columns = [column[0][:150] for column in cursor.description]
            for record in cursor:
                row = [bounded_value(value) for value in record]
                size += len(json.dumps(row, ensure_ascii=True).encode("ascii"))
                if len(rows) == MAX_ROWS or size > MAX_OUTPUT:
                    truncated = True
                    break
                rows.append(row)
    except sqlite3.Error as error:
        translate_error(error)
    return {"columns": columns, "rows": rows, "truncated": truncated}


def preview(dataset, table):
    schema = next((item for item in dataset.tables if item["name"] == table), None)
    if not schema:
        raise ValueError("Unknown table.")
    columns = ", ".join(quote(column["name"]) for column in schema["columns"])
    sql = f"SELECT {columns} FROM {quote(table)} LIMIT 3"
    validate(dataset, sql)
    return execute(dataset, sql)


def health(dataset, table):
    schema = next((item for item in dataset.tables if item["name"] == table), None)
    if not schema:
        raise ValueError("Unknown table.")
    columns = [quote(column["name"]) for column in schema["columns"]]
    counts, repeats = [], []
    try:
        with readonly(dataset.path) as connection:
            authorize(dataset, connection)
            for offset in range(0, len(columns), 20):
                missing = [f"COUNT(CASE WHEN {column} IS NULL OR "
                           f"(TYPEOF({column})='text' AND TRIM({column}, ' \t\r\n\v\f')='') THEN 1 END)"
                           for column in columns[offset:offset + 20]]
                duplicate = [f"COUNT({column}) - COUNT(DISTINCT {column})"
                             for column in columns[offset:offset + 20]]
                sql = f"SELECT COUNT(*), {', '.join(missing + duplicate)} FROM {quote(table)}"
                row_count, *batch = connection.execute(sql).fetchone()
                counts.extend(batch[:len(missing)])
                repeats.extend(batch[len(missing):])
    except sqlite3.Error as error:
        translate_error(error)
    return {"row_count": row_count, "columns": [
        {**column, "missing": count, "repeated": repeat}
        for column, count, repeat in zip(schema["columns"], counts, repeats)
    ]}
