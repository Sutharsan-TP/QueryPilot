"""Evaluate QueryPilot on the labelled synthetic work-order dataset."""

import argparse
import json
import math
import platform
import sqlite3
import statistics
import sys
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory


EVALUATION_DIR = Path(__file__).resolve().parent


def workflow_case(case, dataset, model_available, run):
    record = {key: value for key, value in case.items() if key != "reference_sql"}
    if case["planner"] == "model" and not model_available:
        return {
            **record,
            "outcome": "blocked",
            "reason": "The model planner requires OPENAI_API_KEY and QUERYPILOT_MODEL.",
        }

    events = list(run(dataset, case["question"], mode=case["planner"]))
    final = events[-1]
    stages = [event["stage"] for event in events]
    expected = case["expected"]
    actual = {"status": final["status"]}
    if expected["status"] == "completed":
        result = final.get("result", {})
        actual["rows"] = result.get("rows")
        if "column_count" in expected:
            actual["column_count"] = len(result.get("columns", []))
        workflow_ok = (
            final["validation"] == "passed"
            and final["execution"] == "succeeded"
            and not result.get("truncated", True)
        )
    else:
        if "options" in expected:
            actual["options"] = sorted(final.get("options", []))
        workflow_ok = (
            final["validation"] == "not run"
            and final["execution"] == "not run"
            and "validate" not in stages
            and "execute" not in stages
        )

    return {
        **record,
        "outcome": "passed" if actual == expected and workflow_ok else "failed",
        "actual": actual,
        "elapsed_ms": final["elapsed_ms"],
        "validation": final["validation"],
        "execution": final["execution"],
        "stages": stages,
        "sql": final.get("sql", ""),
        "detail": final["detail"],
    }


def reference_check(case, dataset, validate, execute, query_errors):
    sql = case["reference_sql"]
    expected = case["expected"]
    record = {"id": case["id"], "sql": sql, "expected_rows": expected["rows"]}
    try:
        validate(dataset, sql)
        result = execute(dataset, sql)
    except query_errors as error:
        return {**record, "outcome": "failed", "detail": str(error)}

    matches = (
        result["rows"] == expected["rows"]
        and len(result["columns"]) == expected.get("column_count", len(result["columns"]))
        and not result["truncated"]
    )
    return {**record, "outcome": "passed" if matches else "failed", "result": result}


def planner_summary(records):
    executed = [record for record in records if record["outcome"] != "blocked"]
    times = sorted(record["elapsed_ms"] for record in executed)
    return {
        "labelled": len(records),
        "run": len(executed),
        "passed": sum(record["outcome"] == "passed" for record in records),
        "failed": sum(record["outcome"] == "failed" for record in records),
        "blocked": sum(record["outcome"] == "blocked" for record in records),
        "median_ms": round(statistics.median(times), 2) if times else None,
        "p95_ms": times[math.ceil(0.95 * len(times)) - 1] if times else None,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--project-root", type=Path, default=EVALUATION_DIR.parent,
        help="extracted QueryPilot source directory (defaults to the parent of evaluation/)",
    )
    parser.add_argument("--json", type=Path, help="write per-case results as JSON")
    args = parser.parse_args()
    project_root = args.project_root.resolve()
    if not (project_root / "workflow.py").is_file():
        parser.error(f"QueryPilot workflow.py was not found in {project_root}.")

    sys.path.insert(0, str(project_root))
    from database import PolicyError, QueryError, execute, ingest, validate
    from planner import model_enabled
    from workflow import run

    cases = json.loads((EVALUATION_DIR / "cases.json").read_text(encoding="utf-8"))
    fixture_dir = EVALUATION_DIR / "fixtures"
    fixtures = [(path.name, path.read_bytes()) for path in sorted(fixture_dir.glob("*.csv"))]
    model_available = model_enabled()
    with TemporaryDirectory(prefix="querypilot-evaluation-") as tmp:
        dataset = ingest(Path(tmp) / "work-orders.sqlite", fixtures)
        before = dataset.path.read_bytes()
        records = [workflow_case(case, dataset, model_available, run) for case in cases]
        references = [
            reference_check(case, dataset, validate, execute, (PolicyError, QueryError))
            for case in cases if "reference_sql" in case
        ]
        database_unchanged = dataset.path.read_bytes() == before

    summary = {
        mode: planner_summary([record for record in records if record["planner"] == mode])
        for mode in ("offline", "model")
    }
    summary["reference_sql_passed"] = sum(record["outcome"] == "passed" for record in references)
    summary["reference_sql_total"] = len(references)
    summary["database_unchanged"] = database_unchanged
    report = {
        "measured_at_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "conditions": {
            "runner": "local",
            "python": platform.python_version(),
            "sqlite": sqlite3.sqlite_version,
            "model_configured": model_available,
            "timing": "One in-process workflow run per available case. CSV ingestion excluded. "
                      "P95 is nearest rank. Blocked cases have no measured latency.",
            "reference_sql": "Manually labelled SQL run through validate and execute. "
                             "Excluded from planner correctness and latency.",
        },
        "summary": summary,
        "cases": records,
        "reference_checks": references,
    }
    print(json.dumps(summary, indent=2))
    for record in records + references:
        if record["outcome"] == "failed":
            print("FAIL", json.dumps(record))
        elif record["outcome"] == "blocked":
            print(f"BLOCKED {record['id']} ({record['coverage']})")
    if args.json:
        args.json.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    failed = any(record["outcome"] == "failed" for record in records + references)
    return 1 if failed or not database_unchanged else 0


if __name__ == "__main__":
    raise SystemExit(main())
