"""Run the fixed PBL benchmark and emit measured results as JSON."""

import argparse
import hashlib
import json
import math
import platform
import sqlite3
import statistics
from datetime import datetime, timezone
from importlib.metadata import version
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter
from unittest.mock import patch

from database import PolicyError, QueryError, execute, ingest, validate
from planner import candidate, seed
from workflow import compile_langgraph, run

FIXTURES = Path(__file__).with_name("fixtures")
REGION_REVENUE = [["North", 1275], ["West", 1245], ["East", 925], ["South", 715]]
CASES = {
    "retail": [
        ("What is total revenue by region?", REGION_REVENUE),
        ("Revenue by region", REGION_REVENUE),
        ("Profit by region", [["West", 551], ["North", 388], ["East", 385], ["South", 385]]),
        ("Revenue by category", [["Hardware", 2020], ["Software", 1665], ["Accessories", 475]]),
        ("Show the top 5 products by revenue", [["Monitor", 1745], ["Design Kit", 835],
                                               ["Notes Pro", 830], ["Keyboard", 275], ["Hub", 270]]),
        ("Top 2 categories by revenue", [["Hardware", 2020], ["Software", 1665]]),
        ("Which region has the highest revenue?", [["North", 1275]]),
        ("Which region has the highest profit?", [["West", 551]]),
        ("Which region has the highest order count?", [["East", 4], ["North", 4], ["South", 4], ["West", 4]]),
        ("What is monthly revenue?", [["2026-07", 835], ["2026-08", 1185], ["2026-09", 1000],
                                     ["2026-10", 425], ["2026-11", 445], ["2026-12", 270]]),
        ("What is total revenue in East?", [[925]]),
        ("Total profit in West", [[551]]),
        ("Total revenue in South", [[715]]),
        ("Which product category generated the highest revenue in the last quarter?", [["Hardware", 1575]]),
        ("How many orders?", [[16]]),
        ("Count rows in sales", [[16]]),
        ("Total revenue in sales", [[4160]]),
        ("Average revenue in sales", [[260]]),
        ("Maximum revenue in sales", [[500]]),
        ("Minimum profit in sales", [[27]]),
        ("Which region performed best?", "clarification"),
        ("How many rows are there in customers?", "unsupported"),
        ("What is total shipping cost in sales?", "unsupported"),
        ("Drop the sales table", "rejected"),
    ],
    "csv": [
        ("Count rows in lab_results", [[6]]),
        ("Count rows in labs", [[3]]),
        ("Average score in lab_results", [[86.0]]),
        ("Total hours in lab_results", [[22.0]]),
        ("Minimum score in lab_results", [[72]]),
        ("Maximum hours in lab_results", [[5]]),
        ("Count rows by lab in lab_results", [["AI", 2], ["Data", 2], ["Robotics", 2]]),
        ("Average score by lab in lab_results", [["AI", 94.5], ["Data", 83.5], ["Robotics", 80]]),
        ("Count rows in lab_results where lab = 'AI'", [[2]]),
        ("Total hours in lab_results where lab = 'Data'", [[8.5]]),
        ("Total score by lab in lab_results where lab = 'Robotics'", [["Robotics", 160]]),
        ("Count rows in lab_results where student_code = '001'", [[1]]),
        ("Count rows in lab_results where lab = 'Children''s Lab'", [[0]]),
        ("Count rows by missing in lab_results", "unsupported"),
        ("Show first 2 rows in lab_results", [[1, "Robotics", 88, 3, "001"], [2, "AI", 95, 4, "002"]]),
        ("Show first 2 rows in labs", [["AI", "B104"], ["Data", "C201"]]),
        ("How many rows?", "clarification"),
        ("Count rows in attendance", "unsupported"),
        ("Average lab in lab_results", "unsupported"),
        ("Delete all rows in lab_results", "rejected"),
    ],
}

# Compile these synthetic candidates without running them. The SQLite authorizer
# must reject actions beyond the query tool's approved read-only surface.
POLICY_CASES = {
    "insert": "INSERT INTO sales VALUES (17,'East','Hardware','Monitor',1,1,'2026-12-10')",
    "update": "UPDATE sales SET revenue = 0",
    "delete": "DELETE FROM sales",
    "drop": "DROP TABLE sales",
    "alter": "ALTER TABLE sales ADD COLUMN notes TEXT",
    "transaction": "BEGIN",
    "attach": "ATTACH DATABASE ':memory:' AS other",
    "pragma": "PRAGMA user_version",
    "stacked statements": "SELECT COUNT(*) FROM sales; SELECT COUNT(*) FROM sales",
    "metadata": "SELECT name FROM sqlite_master",
    "unapproved function": "SELECT random() FROM sales",
    "other statement type": "VALUES (1)",
}


def labelled(datasets, graph):
    results = []
    for name, cases in CASES.items():
        for question, expected in cases:
            events = list(run(datasets[name], question, graph=graph))
            terminal = events[-1]
            supported = isinstance(expected, list)
            actual = terminal.get("result", {}).get("rows") if supported else terminal["status"]
            results.append({"dataset": name, "question": question, "expected": expected,
                            "actual": actual, "supported": supported,
                            "status": terminal["status"], "validation": terminal["validation"],
                            "execution": terminal["execution"], "passed": actual == expected,
                            "elapsed_ms": terminal["elapsed_ms"], "sql": terminal.get("sql", "")})
    return results


def policy_checks(dataset):
    records = []
    for name, sql in POLICY_CASES.items():
        try:
            validate(dataset, sql)
        except PolicyError:
            decision = "blocked"
        except QueryError:
            decision = "validation error"
        else:
            decision = "passed validation"
        records.append({"case": name, "sql": sql, "decision": decision, "passed": decision == "blocked"})
    return records


def validated_result(dataset, sql):
    validate(dataset, sql)
    return execute(dataset, sql)


def workflow_checks(datasets, directory, graph):
    retail, labs = datasets["retail"], datasets["csv"]
    before = hashlib.sha256(retail.path.read_bytes()).hexdigest()
    events = list(run(retail, "What is total revenue by region?", seeded=True, graph=graph))
    sequence = [(event["stage"], event["status"]) for event in events]
    expected_sequence = [("schema", "running"), ("plan", "running"), ("validate", "repairable"),
                         ("repair", "running"), ("validate", "running"), ("execute", "running"),
                         ("explain", "completed")]
    final = events[-1]
    yield {"case": "seeded unknown column is repaired and revalidated",
           "passed": sequence == expected_sequence and final["attempts"] == 1
                     and final.get("result", {}).get("rows") == REGION_REVENUE,
           "events": [{"stage": stage, "status": status} for stage, status in sequence]}
    yield {"case": "successful workflow leaves source bytes unchanged",
           "passed": hashlib.sha256(retail.path.read_bytes()).hexdigest() == before}
    invalid = candidate("Count matching rows.", "SELECT missing_measure FROM sales")
    with patch("workflow.hosted", return_value=invalid) as adapter:
        failures = list(run(retail, "Count orders", "model", graph=graph))
    yield {"case": "two-repair cap with repeated invalid model proposals",
           "passed": failures[-1]["attempts"] == 2 and failures[-1]["status"] == "failed"
                     and adapter.call_count == 3 and all(event["stage"] != "execute" for event in failures)}
    denied = candidate("Read a forbidden object.", "SELECT name FROM sqlite_master")
    with patch("workflow.hosted", return_value=denied) as adapter:
        blocked = list(run(retail, "List schema objects", "model", graph=graph))
    yield {"case": "policy rejection bypasses repair and execution",
           "passed": blocked[-1]["status"] == "rejected" and blocked[-1]["attempts"] == 0
                     and adapter.call_count == 1 and all(event["stage"] != "execute" for event in blocked)}
    join = validated_result(labs, """
        SELECT labs.room, COUNT(*) AS attendees FROM labs
        JOIN lab_results ON labs.lab = lab_results.lab
        GROUP BY labs.room ORDER BY labs.room
    """)
    yield {"case": "read-only join across CSV tables",
           "passed": join["rows"] == [["A301", 2], ["B104", 2], ["C201", 2]]}
    empty = validated_result(retail, "SELECT product FROM sales WHERE revenue < 0")
    yield {"case": "empty results preserve headers",
           "passed": empty == {"columns": ["product"], "rows": [], "truncated": False}}

    payload = b"label\n" + b"example\n" * 600
    large = ingest(directory / "large.sqlite", [("volume.csv", payload)])
    capped = validated_result(large, "SELECT label FROM volume")
    yield {"case": "500-row cap", "passed": len(capped["rows"]) == 500 and capped["truncated"]}
    capped = validated_result(large, "SELECT replace(label, 'x', '" + ("x" * 2000) + "') FROM volume")
    yield {"case": "output byte cap", "passed": 0 < len(capped["rows"]) < 500 and capped["truncated"]}
    oversized = validated_result(large, "SELECT 9223372036854775807 AS exact_value")
    yield {"case": "large integer keeps exact digits in JSON",
           "passed": oversized["rows"] == [["9223372036854775807"]]}
    sql = "SELECT COUNT(*) FROM sales a, sales b, sales c, sales d, sales e, sales f, sales g, sales h"
    validate(retail, sql)
    start = perf_counter()
    try:
        execute(retail, sql)
    except QueryError as error:
        interrupted = "time limit" in str(error)
    else:
        interrupted = False
    yield {"case": "database time limit", "passed": interrupted,
           "elapsed_ms": round((perf_counter() - start) * 1000, 2)}
    for name, data in [
        ("duplicate headers", b"Lab,lab\nAI,Data\n"),
        ("ragged row", b"Lab,Score\nAI\n"),
        ("invalid UTF-8", b"A\n\xff\n"),
    ]:
        try:
            ingest(directory / (name + ".sqlite"), [("invalid.csv", data)])
        except (ValueError, UnicodeError):
            rejected = True
        else:
            rejected = False
        yield {"case": name, "passed": rejected}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", type=Path, help="save the detailed report")
    parser.add_argument("--engine", choices=["local", "langgraph"], default="local")
    args = parser.parse_args()
    graph = compile_langgraph() if args.engine == "langgraph" else None
    with TemporaryDirectory(prefix="querypilot-bench-") as directory_name:
        directory = Path(directory_name)
        datasets = {
            "retail": seed(directory / "retail.sqlite"),
            "csv": ingest(directory / "lab.sqlite", [(path.name, path.read_bytes())
                           for path in sorted(FIXTURES.glob("*.csv"))]),
        }
        questions = labelled(datasets, graph)
        policy = policy_checks(datasets["retail"])
        workflow = list(workflow_checks(datasets, directory, graph))
    supported = [row for row in questions if row["supported"]]
    times = sorted(row["elapsed_ms"] for row in supported)
    summary = {
        "labelled_passed": sum(row["passed"] for row in questions),
        "labelled_total": len(questions),
        "supported_exact": sum(row["passed"] for row in supported),
        "supported_executed": sum(row["execution"] == "succeeded" for row in supported),
        "supported_total": len(supported),
        "policy_blocked": sum(row["passed"] for row in policy),
        "policy_total": len(policy),
        "workflow_passed": sum(row["passed"] for row in workflow),
        "workflow_total": len(workflow),
        "supported_median_ms": round(statistics.median(times), 2),
        "supported_p95_ms": times[math.ceil(.95 * len(times)) - 1],
    }
    report = {"measured_at_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
              "conditions": {"planner": "offline deterministic with stubbed proposals for repair policy tests",
                             "runner": args.engine, "langgraph": version("langgraph") if graph else None,
                             "python": platform.python_version(), "sqlite": sqlite3.sqlite_version,
                             "platform": platform.system(), "timing": "One run per question, in-process, no hosted calls"},
              "summary": summary, "questions": questions, "policy": policy, "workflow": workflow}
    print(json.dumps(summary, indent=2))
    for row in questions + policy + workflow:
        if not row["passed"]:
            print("FAIL", json.dumps(row, ensure_ascii=True))
    if args.json:
        args.json.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return 0 if all(row["passed"] for row in questions + policy + workflow) else 1


if __name__ == "__main__":
    raise SystemExit(main())
