"""Stateful query workflow shared by the local and LangGraph runners."""

import re
from time import perf_counter
from typing import TypedDict
from uuid import uuid4

from database import Dataset, PolicyError, QueryError, execute, validate
from followup import filtered_sql
from joins import check_join
from metrics import metric_plan
from planner import OLLAMA_MODEL, ProviderError, gemini, hosted, local_model, offline

MAX_REPAIRS = 2
END = "__end__"


class State(TypedDict, total=False):
    dataset: Dataset
    question: str
    mode: str
    seeded: bool
    request_id: str
    started: float
    attempts: int
    stage: str
    status: str
    detail: str
    plan: str
    sql: str
    options: list[str]
    expected_sql: str
    feedback: str
    validation: str
    execution: str
    query_ms: float
    result: dict
    saved: dict | None
    metric: dict | None
    followup: dict | None
    join: dict | None
    references: list


def resolve(state):
    dataset = state["dataset"]
    return {"stage": "schema", "status": "running", "detail":
            f"Resolved {len(dataset.tables)} table(s) in {dataset.name}."}


def plan(state):
    question = state["question"]
    if state.get("join") is not None:
        try:
            sql, stats = check_join(state["dataset"], state["join"])
        except (ValueError, PolicyError, QueryError) as error:
            return {"stage": "plan", "status": "rejected", "detail": str(error)}
        if stats["duplicate"]:
            return {"stage": "plan", "status": "rejected",
                    "detail": f"Duplicate matches affect {stats['duplicate']} source rows and would add {stats['extra_rows']} joined rows. Totals were blocked."}
        if state.get("saved") and sql != state["saved"]["sql"]:
            return {"stage": "plan", "status": "rejected",
                    "detail": "The generated join no longer matches the saved SQL. Build and save the join again."}
        return {"stage": "plan", "status": "running", "sql": sql,
                "detail": f"Join checked: {stats['total']} source rows, {stats['unmatched']} without a match, no duplicate matches."}
    if state.get("saved"):
        if state.get("followup") is not None:
            saved = state["saved"]
            try:
                if validate(state["dataset"], saved["sql"]) != saved["references"]:
                    raise ValueError("The source query no longer matches the active dataset.")
                followup = state["followup"]
                sql = filtered_sql(state["dataset"], saved["sql"], followup.get("column"), followup.get("value"))
            except (ValueError, PolicyError, QueryError) as error:
                return {"stage": "plan", "status": "rejected", "detail": str(error)}
            return {"stage": "plan", "status": "running", "sql": sql,
                    "detail": "Apply the source filter before grouping, sorting, and limiting results."}
        return {"stage": "plan", "status": "running", "sql": state["saved"]["sql"],
                "detail": "Reusing saved SQL. The current dataset must pass validation."}
    source = "Offline rules"
    try:
        if state.get("metric") is not None:
            source = "Metric definition"
            proposal = metric_plan(state["dataset"], state["metric"])
        elif re.match(r"\s*(?:delete|drop|insert|update|alter|create|truncate|attach|pragma|replace)(?:\s|$)", question, re.I):
            proposal = {"status": "rejected", "plan": "This workspace supports read-only analytical questions."}
        elif state["mode"] == "model":
            source = "OpenAI"
            proposal = hosted(question, state["dataset"])
        else:
            proposal = offline(question, state["dataset"])
            if state["mode"] == "gemini" and proposal["status"] == "unsupported":
                try:
                    proposal = gemini(question, state["dataset"])
                    source = "Gemini"
                except ProviderError as error:
                    proposal = {**proposal, "plan": f"{error} Using Offline rules. {proposal['plan']}"}
            if state["mode"] == "ollama" and proposal["status"] == "unsupported":
                try:
                    proposal = local_model(question, state["dataset"])
                    source = OLLAMA_MODEL
                except ProviderError as error:
                    proposal = {**proposal, "plan": f"{error} Offline mode is still available. {proposal['plan']}"}
    except ProviderError as error:
        return {"stage": "plan", "status": "failed", "detail": str(error)}
    sql = proposal.get("sql", "")
    expected_sql = sql
    if state["seeded"] and sql:
        sql = sql.replace("SUM(revenue)", "SUM(revnue)", 1)
    return {"stage": "plan", "status": "running" if proposal["status"] == "candidate" else proposal["status"],
            "plan": proposal["plan"], "detail": f"{source} · {proposal['plan']}", "sql": sql, "expected_sql": expected_sql,
            "options": proposal.get("options", []), "validation": "not run", "execution": "not run"}


def failure(stage, error, state):
    if isinstance(error, PolicyError):
        return {"stage": stage, "status": "rejected", "validation": "blocked", "detail": str(error)}
    repair_limit = 1 if state["mode"] == "ollama" else MAX_REPAIRS
    can_repair = (error.recoverable and state["attempts"] < repair_limit
                  and (state["mode"] in {"model", "ollama"} or state["seeded"]))
    detail = str(error) if can_repair or not error.recoverable else "SQLite could not resolve the query against the schema."
    return {"stage": stage, "status": "repairable" if can_repair else "failed", "feedback": str(error),
            "detail": detail, "validation" if stage == "validate" else "execution": "failed"}


def check_sql(state):
    try:
        references = validate(state["dataset"], state["sql"])
    except (QueryError, PolicyError) as error:
        if state.get("saved"):
            return {"stage": "validate", "status": "rejected", "validation": "blocked",
                    "detail": f"Saved SQL could not be validated on this dataset. {error}"}
        return failure("validate", error, state)
    if state.get("saved") and state.get("followup") is None and references != state["saved"]["references"]:
        return {"stage": "validate", "status": "rejected", "validation": "blocked",
                "detail": "The saved query uses tables, columns, or column types that differ in this dataset. Check the schema or run the question again."}
    return {"stage": "validate", "status": "running", "validation": "passed", "references": references,
            "detail": "SQLite parsed the statement, bound its schema references, and approved read-only access."}


def query(state):
    started = perf_counter()
    try:
        result = execute(state["dataset"], state["sql"])
    except (QueryError, PolicyError) as error:
        return failure("execute", error, state)
    return {"stage": "execute", "status": "running", "execution": "succeeded",
            "query_ms": round((perf_counter() - started) * 1000, 2), "result": result,
            "detail": f"Fetched {len(result['rows']):,} row(s) through the read-only connection."}


def repair(state):
    updates = {"stage": "repair", "attempts": state["attempts"] + 1,
               "validation": "pending", "execution": "not run"}
    if state["seeded"] and "no such column: revnue" in state["feedback"]:
        proposal = {"status": "candidate", "sql": state["expected_sql"]}
    elif state["mode"] in {"model", "ollama"}:
        feedback = {"previous_sql": state["sql"], "sqlite_error": state["feedback"]}
        try:
            adapter = local_model if state["mode"] == "ollama" else hosted
            proposal = adapter(state["question"], state["dataset"], feedback)
        except ProviderError as error:
            return {**updates, "status": "failed", "detail": str(error)}
    else:
        return {**updates, "status": "failed", "detail": "No offline repair is available for this error."}
    if proposal["status"] != "candidate":
        return {**updates, "status": proposal["status"], "options": proposal.get("options", []),
                "detail": proposal["plan"]}
    return {**updates, "sql": proposal["sql"], "status": "running",
            "plan": proposal.get("plan", state["plan"]),
            "detail": "Revised the draft using SQLite feedback. The new SQL must pass validation."}


def display(value):
    if value is None:
        return "no value"
    if isinstance(value, (int, float)):
        return f"{value:,}" if isinstance(value, int) else f"{value:,.6g}"
    return value[:140]


def explain(state):
    result = state["result"]
    rows, columns = result["rows"], result["columns"]
    if not rows:
        summary = "The query ran successfully and found no matching rows."
    elif len(rows) == 1 and len(columns) == 1:
        label = columns[0].replace("_", " ")
        summary = f"The returned {label} is {display(rows[0][0])}."
    elif len(columns) == 2 and isinstance(rows[0][1], (int, float)):
        metric = columns[1].replace("_", " ")
        summary = f"For {display(rows[0][0])}, the returned {metric} is {display(rows[0][1])}."
        if len(rows) > 1:
            summary += f" The query returned {len(rows):,} rows."
    else:
        summary = f"The query returned {len(rows):,} row(s) across {len(columns)} column(s)."
    if result["truncated"]:
        summary += " The displayed results reached the preview limit."
    return {"stage": "explain", "status": "completed", "detail": summary}


NODES = {"schema": resolve, "plan": plan, "validate": check_sql,
         "execute": query, "repair": repair, "explain": explain}
EDGES = {
    "schema": {"running": "plan"},
    "plan": {"running": "validate"},
    "validate": {"running": "execute", "repairable": "repair"},
    "execute": {"running": "explain", "repairable": "repair"},
    "repair": {"running": "validate"},
    "explain": {},
}


def next_node(stage, state):
    return EDGES[stage].get(state["status"], END)


def local_states(state):
    stage = "schema"
    while stage != END:
        state = {**state, **NODES[stage](state)}
        yield state
        stage = next_node(stage, state)


def compile_langgraph():
    from langgraph.graph import START, StateGraph

    graph = StateGraph(State)
    for name, node in NODES.items():
        graph.add_node(name, node)
    graph.add_edge(START, "schema")
    for name, edges in EDGES.items():
        def route(state, current=name):
            return next_node(current, state)
        targets = {*edges.values(), END}
        graph.add_conditional_edges(name, route, {target: target for target in targets})
    return graph.compile()


def graph_states(graph, initial):
    from langsmith import tracing_context

    with tracing_context(enabled=False):
        yield from graph.stream(initial, stream_mode="values")


def run(dataset, question, mode="offline", seeded=False, graph=None, saved=None, metric=None, followup=None, join=None):
    initial = {"dataset": dataset, "question": question, "mode": mode, "seeded": seeded,
               "request_id": uuid4().hex[:12], "started": perf_counter(), "attempts": 0,
               "validation": "not run", "execution": "not run", "saved": saved, "metric": metric,
               "followup": followup, "join": join}
    states = graph_states(graph, initial) if graph else local_states(initial)
    for state in states:
        if "stage" not in state:
            continue
        event = {key: value for key, value in state.items()
                 if key not in {"dataset", "started", "expected_sql", "feedback", "seeded", "result",
                                "saved", "references", "metric", "followup", "join"}}
        event["elapsed_ms"] = round((perf_counter() - state["started"]) * 1000, 2)
        if state["status"] == "completed":
            event["result"] = state["result"]
            event["references"] = state["references"]
            if state["join"] is not None:
                event["join"] = state["join"]
        yield event
