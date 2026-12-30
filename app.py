"""Run the single-user QueryPilot web application on loopback."""

import argparse
import base64
import binascii
import csv
import json
import sqlite3
import sys
import threading
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

from database import execute, quote, validate, MAX_UPLOAD, QueryError, PolicyError, health, ingest, open_csv, preview
from investigations import investigate
from developer_mode import DEV_COMMANDS, FILES as DEV_FILES, checkout, dispatch_dev, developer_preview, runtime_image
from metrics import metric_plan
from local_commands import (
    COMMAND, PLAN_COMPARISON, RUN_COMPARISON, comparison_files, csv_to_report,
    fingerprint, plan_comparison, run_comparison, WORKSPACE_PLAN, workspace_action,
)
from joins import check_join
from planner import gemini_enabled, gemini_setup, model_enabled, seed
from workflow import compile_langgraph, run

STATIC = Path(__file__).with_name("web")
IDLE_SECONDS = 3600
ENCODED_UPLOAD = (MAX_UPLOAD * 4 // 3) + 24_000
COMPARISON_PLAN_SECONDS = 600
LOCAL_COMMANDS = (COMMAND, PLAN_COMPARISON, RUN_COMPARISON, WORKSPACE_PLAN)
REPAIR_QUESTION = "What is total revenue by region?"


def impact_value(dataset, metric):
    """Recalculate the overall value, never sum a truncated set of groups."""
    if not dataset:
        return None
    plan = metric_plan(dataset, metric)
    total = metric_plan(dataset, {**metric, "group": ""})
    if "sql" not in plan or "sql" not in total:
        return {"error": "Check source fields"}
    try:
        validate(dataset, total["sql"])
        return {"value": execute(dataset, total["sql"])["rows"][0][0]}
    except (QueryError, PolicyError):
        return {"error": "Calculation unavailable"}


class Workspace:
    def __init__(self, directory, graph):
        self.directory = Path(directory)
        self.graph = graph
        self.lock = threading.Lock()
        self.command_lock = threading.Lock()
        self.comparison_plans = OrderedDict()
        self.developer_plans = {}
        self.last_access = monotonic()
        self.dataset = None
        self.preview_cache = OrderedDict()
        self.sample = seed(self.directory / "retail.sqlite")
        self.dataset = self.sample

    def replace(self, dataset):
        previous, self.dataset = self.dataset, dataset
        self.preview_cache.clear()
        if previous and not previous.sample:
            previous.path.unlink(missing_ok=True)
        self.last_access = monotonic()

    def expire(self):
        with self.lock:
            if self.dataset and not self.dataset.sample and monotonic() - self.last_access >= IDLE_SECONDS:
                self.replace(None)

    def upload(self, files, table_name=None, mapping=None, trim=False):
        path = self.directory / f"{uuid4().hex}.sqlite"
        try:
            dataset = ingest(path, files, table_name, mapping, trim)
        except BaseException:
            path.unlink(missing_ok=True)
            raise
        self.replace(dataset)

    def sql_preview(self, statement):
        if isinstance(statement, str) and statement in self.preview_cache:
            self.preview_cache.move_to_end(statement)
            return self.preview_cache[statement]
        references = validate(self.dataset, statement)
        result = {"references": references, "result": execute(self.dataset, statement)}
        if len(json.dumps(result)) <= 64_000:
            self.preview_cache[statement] = result
            while len(self.preview_cache) > 8:
                self.preview_cache.popitem(last=False)
        return result

    def data(self):
        self.last_access = monotonic()
        return {"dataset": self.dataset.metadata() if self.dataset else None,
                "model": model_enabled(), "gemini": gemini_enabled(), "gemini_setup": gemini_setup(), "engine": "LangGraph" if self.graph else "Local state machine"}


class Handler(BaseHTTPRequestHandler):
    server_version = "QueryPilot"

    def setup(self):
        super().setup()
        self.connection.settimeout(30)

    def log_message(self, *args):
        pass

    @property
    def workspace(self):
        return self.server.workspace

    def trusted_request(self):
        port = self.server.server_address[1]
        hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
        host = self.headers.get("Host", "").lower()
        return host in hosts and self.headers.get("Origin", f"http://{host}") == f"http://{host}"

    def headers_for(self, status, media_type, length=None):
        self.send_response(status)
        self.send_header("Content-Type", media_type)
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; script-src 'self'; style-src 'self'; "
                         "img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
        if length is not None:
            self.send_header("Content-Length", str(length))
        self.end_headers()

    def send_json(self, body, status=200):
        content = json.dumps(body, ensure_ascii=True).encode("ascii")
        self.headers_for(status, "application/json; charset=utf-8", len(content))
        self.wfile.write(content)

    def error(self, status, message):
        self.send_json({"error": message}, status)

    def get_payload(self, limit):
        if self.headers.get_content_type() != "application/json":
            raise ValueError("Expected an application/json request.")
        length = int(self.headers.get("Content-Length", "0"))
        if not 0 < length <= limit:
            raise ValueError("The request body is empty or exceeds the size limit.")
        payload = json.loads(self.rfile.read(length))
        if not isinstance(payload, dict):
            raise ValueError("Expected a JSON object.")
        return payload

    def do_GET(self):
        if not self.trusted_request():
            self.error(403, "Use the local QueryPilot address.")
            return
        url = urlsplit(self.path)
        if url.path.startswith("/developer-runtime/"):
            try:
                content = runtime_image(url.path.rsplit("/",1)[-1],self.workspace.developer_plans)
            except ValueError as error:
                self.error(404,str(error))
                return
            self.headers_for(200,"image/png",len(content))
            self.wfile.write(content)
            return
        if url.path.startswith("/developer-preview/"):
            try:
                content = developer_preview(url.path.rsplit("/",1)[-1], self.workspace.developer_plans).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(content)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'; "
                                 "base-uri 'none'; form-action 'none'; frame-ancestors 'self'")
                self.end_headers()
                self.wfile.write(content)
            except (ValueError, OSError):
                self.error(409, "Preview expired or source changed. Prepare a new combined diff.")
            return
        assets = {"/": ("index.html", "text/html"), "/styles.css": ("styles.css", "text/css"),
                  "/ui.js": ("ui.js", "text/javascript"), "/period.mjs": ("period.mjs", "text/javascript"),
                  "/agent_history.mjs": ("agent_history.mjs", "text/javascript")}
        if url.path in assets:
            filename, media_type = assets[url.path]
            content = (STATIC / filename).read_bytes()
            self.headers_for(200, media_type + "; charset=utf-8", len(content))
            self.wfile.write(content)
            return
        if url.path == "/api/commands":
            self.send_json({"version": 1, "commands": LOCAL_COMMANDS, "gemini": gemini_enabled(), "gemini_setup": gemini_setup(),
                            "developer_files": DEV_FILES if checkout() else []})
            return
        with self.workspace.lock:
            if url.path == "/api/project-source":
                dataset = self.workspace.dataset
                requested = parse_qs(url.query).get("dataset", [""])[0]
                if not dataset or requested != dataset.path.stem:
                    self.error(409, "Reconnect the project data before exporting it.")
                elif dataset.path.stat().st_size > MAX_UPLOAD:
                    self.error(400, "This dataset exceeds the portable project size limit.")
                else:
                    self.send_json({"name": "project-data.sqlite", "data": base64.b64encode(dataset.path.read_bytes()).decode("ascii")})
            elif url.path == "/api/dataset":
                self.send_json(self.workspace.data())
            elif url.path in {"/api/preview", "/api/health"} and self.workspace.dataset:
                try:
                    params = parse_qs(url.query)
                    if params.get("dataset", [""])[0] != self.workspace.dataset.path.stem:
                        self.error(409, "The active dataset changed. Reload the workspace.")
                        return
                    table = params.get("table", [""])[0]
                    inspect_table = health if url.path == "/api/health" else preview
                    result = inspect_table(self.workspace.dataset, table)
                    self.workspace.last_access = monotonic()
                    self.send_json(result)
                except (ValueError, QueryError, PolicyError) as error:
                    self.error(400, str(error))
            else:
                self.error(404, "This resource is unavailable.")

    def do_POST(self):
        if not self.trusted_request():
            self.error(403, "Use the local QueryPilot address.")
            return
        path = urlsplit(self.path).path
        if path not in {"/api/query", "/api/dataset", "/api/sample", "/api/remove", "/api/csv-headers", "/api/join-check", "/api/investigate", "/api/analytics-rows", "/api/sql-preview", "/api/import-preview", "/api/commands"}:
            self.error(404, "This action is unavailable.")
            return
        try:
            payload = self.get_payload(ENCODED_UPLOAD if path in {"/api/dataset", "/api/csv-headers", "/api/import-preview", "/api/commands"} else 256_000)
        except (ValueError, TimeoutError):
            self.error(400, "Invalid request or upload size. The file limit is 12 MB combined.")
            return
        try:
            if path == "/api/commands":
                if payload.get("command") not in [item["name"] for item in LOCAL_COMMANDS] + list(DEV_COMMANDS):
                    raise ValueError("Unknown local command.")
                if not self.workspace.command_lock.acquire(blocking=False):
                    self.error(409, "A local report command is already running.")
                    return
                try:
                    self.dispatch_command(payload)
                finally:
                    self.workspace.command_lock.release()
                return
            with self.workspace.lock:
                if path == "/api/query":
                    self.ask(payload)
                    return
                if path == "/api/sql-preview":
                    dataset = self.workspace.dataset
                    if not dataset or payload.get("dataset") != dataset.path.stem:
                        self.error(409, "The active dataset changed. Reopen the SQL editor.")
                        return
                    statement = payload.get("sql")
                    self.workspace.last_access = monotonic()
                    self.send_json(self.workspace.sql_preview(statement))
                    return
                if path == "/api/analytics-rows":
                    dataset = self.workspace.dataset
                    if not dataset or payload.get("dataset") != dataset.path.stem:
                        self.error(409, "The active dataset changed. Reopen Analytics.")
                        return
                    table = next((item for item in dataset.tables if item["name"] == payload.get("table")), None)
                    fields = payload.get("fields")
                    if not table or not isinstance(fields, list) or not 1 <= len(fields) <= 2:
                        raise ValueError("Select a table and one or two numeric fields.")
                    names = [column["name"] for column in table["columns"]]
                    if any(not isinstance(field, str) or field not in names for field in fields):
                        raise ValueError("Choose fields from this table.")
                    if payload.get("stacked") is True:
                        if len(fields) != 2 or fields[0] == fields[1]:
                            raise ValueError("Choose two different grouping fields.")
                        first, second = map(quote, fields)
                        sql = (f"SELECT {first}, {second}, COUNT(*) FROM {quote(table['name'])} "
                               f"GROUP BY {first}, {second} ORDER BY 1, 2")
                        validate(dataset, sql)
                        self.workspace.last_access = monotonic()
                        self.send_json(execute(dataset, sql))
                        return
                    projection = ", ".join(map(quote, names))
                    matches = payload.get("matches")
                    if matches is not None:
                        if (not isinstance(matches, list) or len(matches) != len(fields)
                                or any(value is not None and not isinstance(value, (str, int, float)) for value in matches)):
                            raise ValueError("Invalid chart selection.")
                        predicate = " AND ".join(f"{quote(field)} IS ?" for field in fields)
                    else:
                        predicate = " AND ".join(f"typeof({quote(field)}) IN ('integer', 'real')" for field in fields)
                    if "months" in payload:
                        months, date = payload["months"], payload.get("date")
                        if (matches is None or date not in names or not isinstance(months, list)
                                or len(months) != 2 or not all(isinstance(m, str) for m in months)):
                            raise ValueError("Invalid date selection.")
                        predicate += f" AND typeof({quote(date)})='text' AND strftime('%Y-%m', {quote(date)}) IN (?, ?)"
                        matches = matches + months
                    sql = f"SELECT {projection} FROM {quote(table['name'])} WHERE {predicate}"
                    self.workspace.last_access = monotonic()
                    validate(dataset, sql, matches or ())
                    self.send_json(execute(dataset, sql, matches or ()))
                    return
                if path == "/api/investigate":
                    dataset = self.workspace.dataset
                    if not dataset or payload.get("dataset") != dataset.path.stem:
                        self.error(409, "The active dataset changed. Reopen the investigation.")
                        return
                    self.send_json(investigate(dataset, payload))
                    self.workspace.last_access = monotonic()
                    return
                if path == "/api/join-check":
                    dataset = self.workspace.dataset
                    if not dataset or payload.get("dataset") != dataset.path.stem:
                        self.error(409, "The active dataset changed. Reopen the join builder.")
                        return
                    if not isinstance(payload.get("join"), dict):
                        raise ValueError("Choose a join definition.")
                    sql, stats = check_join(dataset, payload["join"], include_examples=True)
                    self.workspace.last_access = monotonic()
                    self.send_json({"sql": sql, **stats})
                    return
                if path == "/api/sample":
                    self.workspace.replace(self.workspace.sample)
                elif path == "/api/remove":
                    self.workspace.replace(None)
                else:
                    files = payload.get("files")
                    if not isinstance(files, list) or not 1 <= len(files) <= 8:
                        raise ValueError("Choose one SQLite database or up to eight CSV files.")
                    entries = []
                    for item in files:
                        if not isinstance(item, dict) or not all(
                                isinstance(item.get(key), str) for key in ("name", "data")):
                            raise ValueError("The upload has an invalid file entry.")
                        entries.append((item["name"], base64.b64decode(item["data"], validate=True)))
                    if path == "/api/csv-headers":
                        if len(entries) != 1 or not entries[0][0].lower().endswith(".csv"):
                            raise ValueError("Choose one CSV to inspect its headers.")
                        if len(entries[0][1]) > MAX_UPLOAD:
                            raise ValueError("The CSV must be 12 MB or less.")
                        headers, _ = open_csv(entries[0][1])
                        self.send_json({"headers": headers})
                        return
                    table_name = payload.get("table_name")
                    if table_name is not None and not isinstance(table_name, str):
                        raise ValueError("The CSV table name must be text.")
                    if path == "/api/import-preview":
                        if "expected_dataset" in payload and (not self.workspace.dataset or
                                payload["expected_dataset"] != self.workspace.dataset.path.stem):
                            self.error(409, "Active data changed. Reload before comparing.")
                            return
                        joins = payload.get("joins", [])
                        if not isinstance(joins, list) or len(joins) > 12 or any(not isinstance(join, dict) for join in joins):
                            raise ValueError("Invalid saved join list.")
                        with TemporaryDirectory(dir=self.workspace.directory) as stage:
                            candidate = ingest(Path(stage) / "preview.sqlite", entries, table_name, payload.get("mapping"), payload.get("trim") is True)
                            checks = []
                            for definition in joins:
                                try:
                                    _, stats = check_join(candidate, definition)
                                    checks.append(stats)
                                except (ValueError, QueryError, PolicyError) as error:
                                    checks.append({"error": str(error)})
                            metrics = payload.get("metrics", [])
                            if not isinstance(metrics, list) or len(metrics) > 16 or any(
                                    not isinstance(item, dict) for item in metrics):
                                raise ValueError("Invalid metric list.")
                            impact = [{"before": impact_value(self.workspace.dataset, item),
                                       "after": impact_value(candidate, item)} for item in metrics]
                            self.send_json({"candidate": candidate.metadata(), "checks": checks, "impact": impact})
                        return
                    expected = payload.get("expected_dataset")
                    if expected is not None and (not self.workspace.dataset or self.workspace.dataset.path.stem != expected):
                        self.error(409, "The active dataset changed after the preview. Upload again to review the replacement.")
                        return
                    self.workspace.upload(entries, table_name, payload.get("mapping"), payload.get("trim") is True)
                self.send_json(self.workspace.data())
        except UnicodeError:
            self.error(400, "Save the upload as UTF-8 CSV and try again.")
        except (csv.Error, sqlite3.Error, binascii.Error):
            self.error(400, "The file is malformed or exceeds a supported SQLite or CSV limit.")
        except (ValueError, QueryError, PolicyError) as error:
            self.error(400, str(error))
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            return

    def dispatch_command(self, payload):
        command = payload["command"]
        workspace = self.workspace
        if command in DEV_COMMANDS:
            self.send_json(dispatch_dev(payload, workspace.developer_plans))
            return
        if command == COMMAND["name"]:
            self.send_json(csv_to_report(payload, workspace.directory, workspace.graph))
            return

        if command == WORKSPACE_PLAN["name"]:
            dataset = workspace.dataset
            if payload.get("dataset") != (dataset.path.stem if dataset else None):
                dataset = None
            self.send_json(workspace_action(payload, dataset))
            return

        plans = workspace.comparison_plans
        now = monotonic()
        while plans and next(iter(plans.values()))[0] <= now:
            plans.popitem(last=False)
        if command == PLAN_COMPARISON["name"]:
            result, snapshot = plan_comparison(payload, workspace.directory)
            if snapshot is not None:
                key = uuid4().hex
                plans[key] = (monotonic() + COMPARISON_PLAN_SECONDS, snapshot)
                if len(plans) > 8:
                    plans.popitem(last=False)
                result["plan_id"] = key
            self.send_json(result)
            return

        key = payload.get("plan_id")
        if not isinstance(key, str) or key not in plans:
            self.error(409, "This plan expired or was used. Prepare a new plan.")
            return
        files = comparison_files(payload)
        _, snapshot = plans[key]
        if fingerprint(files) != snapshot["fingerprint"]:
            self.error(409, "The CSVs changed after review. Prepare a new plan.")
            return
        del plans[key]
        if payload.get("stream") is not True:
            self.send_json(run_comparison(files, snapshot, workspace.directory, lambda *_: None))
            return

        self.headers_for(200, "application/x-ndjson; charset=utf-8")

        def emit(message):
            self.wfile.write((json.dumps(message, ensure_ascii=True) + "\n").encode("ascii"))
            self.wfile.flush()

        def progress(stage, detail):
            emit({"kind": "progress", "stage": stage, "detail": detail})

        try:
            result = run_comparison(files, snapshot, workspace.directory, progress)
            emit({"kind": "result", "result": result})
        except (ValueError, QueryError, PolicyError) as error:
            emit({"kind": "error", "detail": str(error)})
        except sqlite3.Error:
            emit({"kind": "error", "detail": "SQLite could not compare the staged files."})

    def ask(self, payload):
        dataset = self.workspace.dataset
        question = payload.get("question")
        mode = payload.get("mode", "offline")
        saved = payload.get("saved")
        metric = payload.get("metric")
        followup = payload.get("followup")
        join = payload.get("join")
        seeded = payload.get("repair_demo") is True
        if not dataset:
            self.error(409, "Load a dataset before asking a question.")
            return
        if payload.get("dataset") != dataset.path.stem:
            self.error(409, "The active dataset changed. Reload the workspace.")
            return
        if not isinstance(question, str) or not 0 < len(question.strip()) <= 600:
            self.error(400, "Enter a question of 1–600 characters.")
            return
        if saved is not None:
            if (not isinstance(saved, dict) or not isinstance(saved.get("sql"), str)
                    or not isinstance(saved.get("references"), list)):
                self.error(400, "This saved query is missing its SQL or schema information.")
                return
            mode, seeded = "offline", False
        if metric is not None:
            if saved is not None or not isinstance(metric, dict):
                self.error(400, "Choose either a saved query or a metric definition.")
                return
            mode, seeded = "offline", False
        if followup is not None and (not saved or not isinstance(followup, dict)):
            self.error(400, "Choose a source query and a follow-up filter.")
            return
        if join is not None:
            if metric is not None or followup is not None or not isinstance(join, dict):
                self.error(400, "Use a join definition on its own.")
                return
            mode, seeded = "offline", False
        if mode not in ("offline", "ollama", "gemini", "model") or (mode == "model" and not model_enabled()):
            self.error(400, "This planner mode is unavailable.")
            return
        if seeded and (not dataset.sample or mode != "offline" or question.strip() != REPAIR_QUESTION):
            self.error(400, "Use the seeded repair demo with the retail sample in Offline mode.")
            return
        self.workspace.last_access = monotonic()
        self.headers_for(200, "application/x-ndjson; charset=utf-8")
        final = None
        try:
            for event in run(dataset, question.strip(), mode, seeded, self.workspace.graph,
                             saved=saved, metric=metric, followup=followup, join=join):
                final = event
                self.wfile.write((json.dumps(event, ensure_ascii=True) + "\n").encode("ascii"))
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            return
        except Exception as error:
            request_id = final["request_id"] if final else uuid4().hex[:12]
            print(f"{request_id} workflow_error={type(error).__name__}", file=sys.stderr, flush=True)
            message = {"request_id": request_id, "status": "failed", "stage": "workflow",
                       "detail": "The workflow stopped unexpectedly. Try again with a simpler question."}
            self.wfile.write((json.dumps(message) + "\n").encode("ascii"))
            return
        if final:
            print(f"{final['request_id']} mode={mode} status={final['status']} "
                  f"validation={final['validation']} execution={final['execution']} "
                  f"repairs={final['attempts']} elapsed_ms={final['elapsed_ms']}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--engine", choices=["local", "langgraph"], default="local")
    args = parser.parse_args()
    try:
        graph = compile_langgraph() if args.engine == "langgraph" else None
    except ImportError:
        parser.error("Install requirements-langgraph.txt before selecting the LangGraph engine.")
    with TemporaryDirectory(prefix="querypilot-") as directory:
        workspace = Workspace(directory, graph)
        stop = threading.Event()

        def expire_inactive():
            while not stop.wait(30):
                workspace.expire()

        cleanup = threading.Thread(target=expire_inactive, daemon=True)
        cleanup.start()
        try:
            with ThreadingHTTPServer(("127.0.0.1", args.port), Handler) as server:
                server.workspace = workspace
                print(f"QueryPilot is running at http://127.0.0.1:{server.server_address[1]}", flush=True)
                server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            stop.set()
            cleanup.join()


if __name__ == "__main__":
    main()
