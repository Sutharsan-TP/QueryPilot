import base64
import hashlib
import io
import json
import threading
import unittest
from http.client import IncompleteRead
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import MagicMock, patch
from urllib.request import Request, urlopen

from app import Handler, Workspace
from desktop import download_installer


class ProjectTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def test_update_staging(self):
        target = self.root / "setup.exe"
        digest = hashlib.sha256(b"complete").hexdigest()
        with patch("desktop.urlopen", side_effect=IncompleteRead(b"partial")):
            with self.assertRaises(ValueError):
                download_installer("local", target, digest)
        with patch("desktop.urlopen", return_value=io.BytesIO(b"partial")):
            with self.assertRaises(ValueError):
                download_installer("local", target, digest)
        self.assertEqual(list(self.root.iterdir()), [])
        with patch("desktop.urlopen", return_value=io.BytesIO(b"complete")):
            download_installer("local", target, digest)
        self.assertEqual(target.read_bytes(), b"complete")

    def test_staged_impact_and_month_evidence(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        server.workspace = Workspace(self.root, None)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)

        def post(path, payload):
            url = f"http://127.0.0.1:{server.server_port}/api/{path}"
            with urlopen(Request(url, json.dumps(payload).encode(), {"Content-Type":"application/json"}), timeout=5) as response:
                return json.load(response)

        def files(rows):
            raw = ("region,amount,day\n" + rows).encode()
            return [{"name":"sales.csv", "data":base64.b64encode(raw).decode()}]

        data = post("dataset", {"files":files("A,5,2026-01-01\nA,7,2026-02-01\nB,18,2026-03-01\n")})
        key = data["dataset"]["id"]
        metric = dict(table="sales", group="region", measure="amount", operation="average")
        preview = post("import-preview", dict(expected_dataset=key, metrics=[metric, dict(metric, group="gone")],
                                               files=files("C,40,2026-01-01\n")))
        self.assertEqual(preview["impact"][0], {"before":{"value":10}, "after":{"value":40}})
        self.assertIn("error", preview["impact"][1]["after"])
        rows = post("analytics-rows", dict(dataset=key, table="sales", fields=["region"], matches=["A"],
                                          date="day", months=["2026-02", "2026-03"]))
        self.assertEqual(rows["rows"], [["A",7,"2026-02-01"]])


    def test_csv_report_command_keeps_active_data_and_upload_rows_local(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        server.workspace = Workspace(self.root, None)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        base = f"http://127.0.0.1:{server.server_port}/api"

        def request(path, body=None):
            data = json.dumps(body).encode() if body is not None else None
            with urlopen(Request(base + path, data, {"Content-Type": "application/json"}), timeout=5) as response:
                return json.load(response)

        def csv(name, data):
            return {"name": name, "data": base64.b64encode(data.encode()).decode()}

        start = request("/dataset")["dataset"]["id"]
        discovery = request("/commands")
        self.assertFalse(discovery["commands"][0]["replaces_active_dataset"])
        proposal = {"status": "candidate", "plan": "Sum amount", "sql": "SELECT SUM(amount) FROM report_data"}
        message = {"candidates": [{"content": {"parts": [{"text": json.dumps(proposal)}]}}]}
        response = MagicMock(status=200)
        response.__enter__.return_value = response
        response.read.return_value = json.dumps(message).encode()
        with patch.dict("os.environ", {"GEMINI_API_KEY": "fake-test-key", "QUERYPILOT_GEMINI_FREE_PROJECT": "1"}):
            with patch("planner.HTTPSConnection") as connection:
                connection.return_value.getresponse.return_value = response
                report = request("/commands", {
                    "command": "csv_to_report", "planner": "gemini", "question": "How did we do?",
                    "current": csv("current.csv", "name,amount\nprivate row,15\n"),
                    "baseline": csv("earlier.csv", "name,amount\nprivate earlier row,10\n"),
                })
        connection.return_value.request.assert_called_once()
        body = connection.return_value.request.call_args.args[2]
        self.assertIn(b"report_data", body)
        self.assertNotIn(b"private row", body)
        self.assertNotIn(b"private earlier row", body)
        self.assertEqual(report["draft"]["result"]["rows"], [[15]])
        self.assertEqual(report["baseline"]["result"]["rows"], [[10]])
        self.assertEqual(request("/dataset")["dataset"]["id"], start)
        self.assertEqual(list(self.root.iterdir()), [self.root / "retail.sqlite"])

    def test_agent_approval_binds_files_and_streams_local_comparison(self):
        from urllib.error import HTTPError

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        server.workspace = Workspace(self.root, None)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        address = f"http://127.0.0.1:{server.server_port}/api/commands"

        def post(payload):
            request = Request(address, json.dumps(payload).encode(), {"Content-Type":"application/json"})
            with urlopen(request, timeout=5) as response:
                return response.read()

        def csv(name, data):
            return {"name":name, "data":base64.b64encode(data.encode()).decode()}

        files = {"baseline":csv("before.csv", "region,revenue\nprivate earlier,15\n"),
                 "current":csv("after.csv", "region,revenue\nprivate current,20\n")}
        proposal = {"command":"compare_csv_metric", "operation":"sum", "measure":"revenue",
                    "group":"region", "question":""}
        cases = [
            ("gemini", "planner.HTTPSConnection", {"candidates":[{"content":{"parts":[{"text":json.dumps(proposal)}]}}]}),
            ("ollama", "planner.HTTPConnection", {"message":{"content":json.dumps(proposal)}}),
        ]
        for provider, transport, reply in cases:
            with self.subTest(provider=provider), patch.dict("os.environ", {
                "GEMINI_API_KEY":"fake-key", "QUERYPILOT_GEMINI_FREE_PROJECT":"1",
            }), patch(transport) as connection:
                response = MagicMock(status=200)
                response.__enter__.return_value = response
                response.read.return_value = json.dumps(reply).encode()
                connection.return_value.getresponse.return_value = response
                plan = json.loads(post({"command":"plan_csv_comparison",
                                        "question":"Show revenue shifts by region", "planner":provider, **files}))
                body = connection.return_value.request.call_args.args[2]
                self.assertIn(b"compare_csv_metric", body)
                self.assertNotIn(b"private earlier", body)
                self.assertNotIn(b"private current", body)
                self.assertNotIn(b"before.csv", body)
                self.assertEqual(plan["planner"], provider)
                self.assertEqual(plan["status"], "review")

                approved = {"command":"run_csv_comparison", "plan_id":plan["plan_id"], "stream":True, **files}
                substituted = {**approved, "current":csv("after.csv", "region,revenue\nprivate current,900\n")}
                with self.assertRaises(HTTPError) as error:
                    post(substituted)
                self.assertEqual(error.exception.code, 409)
                error.exception.close()

                events = [json.loads(line) for line in post(approved).splitlines()]
                self.assertEqual([item["stage"] for item in events[:-1]], ["stage","validate","execute","prepare"])
                self.assertEqual(events[-1]["result"]["baseline"]["rows"], [["private earlier",15]])
                self.assertEqual(events[-1]["result"]["current"]["rows"], [["private current",20]])
                connection.return_value.request.assert_called_once()
                with self.assertRaises(HTTPError) as error:
                    post(approved)
                self.assertEqual(error.exception.code, 409)
                error.exception.close()

        with patch("local_commands.gemini_json", side_effect=ValueError("unavailable")):
            fallback = json.loads(post({"command":"plan_csv_comparison",
                                       "question":"Compare total revenue by region", "planner":"gemini", **files}))
        self.assertEqual(fallback["status"], "review")
        self.assertEqual(fallback["planner"], "offline")
        self.assertEqual(server.workspace.dataset, server.workspace.sample)
        self.assertEqual(list(self.root.iterdir()), [self.root / "retail.sqlite"])

    def test_workspace_plan_has_a_bounded_catalog_and_sends_only_metadata(self):
        from local_commands import workspace_action

        workspace = Workspace(self.root, None)
        workspace.upload([("sales.csv", b"region,revenue\nprivate-value,42\n")])
        request = {"planner":"ollama", "question":"Make a revenue chart", "projects":["Demo"],
                   "library":["Revenue totals"], "saved_workflow":True}
        with patch("local_commands.ollama_json", return_value=json.dumps({
            "command":"create_chart", "target":"sales", "group":"region", "operation":"sum",
            "measure":"revenue", "chart":"bar", "destination":"publish", "sql":"DROP TABLE sales",
        })) as provider:
            plan = workspace_action(request,workspace.dataset)
        self.assertEqual(plan["status"],"review")
        self.assertEqual(plan["section"],"Analytics")
        self.assertNotIn("sql",plan["args"])
        messages = provider.call_args.args[0]
        self.assertNotIn("private-value",str(messages))
        self.assertNotIn("42",str(messages))
        for action in ("open_project","profile_table","run_query","create_chart",
                       "run_saved_question","run_saved_workflow","simulate_revenue"):
            self.assertIn(action,str(messages))
        with patch("local_commands.gemini_json",return_value='{"command":"replace_dataset"}'):
            rejected = workspace_action({**request,"planner":"gemini"},workspace.dataset)
        self.assertEqual(rejected["status"],"clarification")
        self.assertEqual(workspace.dataset.tables[0]["name"],"sales")

    def test_comparison_recipe_revalidates_new_files_without_calling_a_model(self):
        from local_commands import comparison_files, plan_comparison, run_comparison

        def csv(name, text):
            return {"name":name,"data":base64.b64encode(text.encode()).decode()}

        request = {"question":"Weekly revenue","planner":"gemini",
                   "recipe":{"operation":"sum","measure":"revenue","group":"region"},
                   "baseline":csv("older.csv","region,revenue\nEast,30\n"),
                   "current":csv("new.csv","region,revenue\nEast,44\n")}
        with patch("local_commands.gemini_json") as gemini, patch("local_commands.ollama_json") as ollama:
            plan, snapshot = plan_comparison(request,self.root)
            self.assertEqual(plan["status"],"review")
            self.assertEqual(plan["planner"],"recipe")
            result = run_comparison(comparison_files(request),snapshot,self.root,lambda *_: None)
            self.assertEqual(result["current"]["rows"],[["East",44]])
            incompatible = {**request,"current":csv("changed.csv","region,profit\nEast,44\n")}
            with self.assertRaises(ValueError):
                plan_comparison(incompatible,self.root)
            gemini.assert_not_called()
            ollama.assert_not_called()
        self.assertEqual(list(self.root.iterdir()),[])

    def test_developer_diff_requires_approval_and_rejects_stale_source(self):
        from developer_mode import dispatch_dev
        (self.root / ".git").mkdir()
        (self.root / "web").mkdir()
        (self.root / "web" / "index.html").write_text("<main>QueryPilot</main>")
        source = self.root / "app.py"
        source.write_bytes(b"VALUE = 1\r\n")
        plans = {}
        with patch.dict("os.environ",{"QUERYPILOT_DEV_ROOT": str(self.root)}), patch(
            "developer_mode.ollama_json",return_value='{"replacement":"VALUE = 2","summary":"Change value"}'
        ):
            read = dispatch_dev({"command":"dev_read","file":"app.py"},plans)
            payload = {"command":"dev_plan","file":"app.py","version":read["version"],
                       "planner":"ollama","task":"Change the value","start":1,"end":1}
            with self.assertRaises(ValueError):
                dispatch_dev(payload,plans)
            context = dispatch_dev({**payload,"command":"dev_context"},plans)
            self.assertGreater(context["input_tokens_estimate"],0)
            self.assertIn("VALUE = 1",context["messages"][1]["content"])
            with self.assertRaises(ValueError):
                dispatch_dev({**payload,"context_id":context["context_id"],"task":"Different request"},plans)
            gemini_payload = {**payload,"planner":"gemini"}
            with patch("developer_mode.gemini_json") as gemini:
                gemini_context = dispatch_dev({**gemini_payload,"command":"dev_context"},plans)
                with self.assertRaises(ValueError):
                    dispatch_dev({**gemini_payload,"context_id":gemini_context["context_id"]},plans)
                gemini.assert_not_called()
            proposal = dispatch_dev({**payload,"context_id":context["context_id"]},plans)
            self.assertIn("+VALUE = 2",proposal["diff"])
            self.assertEqual(source.read_bytes(),b"VALUE = 1\r\n")
            apply = {"command":"dev_apply","file":"app.py","edit_id":proposal["edit_id"]}
            with self.assertRaises(ValueError):
                dispatch_dev(apply,plans)
            source.write_bytes(b"VALUE = 3\r\n")
            with self.assertRaises(ValueError):
                dispatch_dev({**apply,"approved":True},plans)
            source.write_bytes(b"VALUE = 1\r\n")
            dispatch_dev({**apply,"approved":True},plans)
            self.assertEqual(source.read_bytes(),b"VALUE = 2\r\n")
            with self.assertRaises(ValueError):
                dispatch_dev({"command":"dev_check","file":"app.py"},plans)
            self.assertEqual(dispatch_dev({"command":"dev_check","file":"app.py","approved":True},plans)["status"],"passed")
            with self.assertRaises(ValueError):
                dispatch_dev({"command":"dev_read","file":"../secret"},plans)

            undo = dispatch_dev({"command":"dev_undo_preview","file":"app.py"},plans)
            self.assertIn("+VALUE = 1",undo["diff"])
            restore = {"command":"dev_undo","file":"app.py","version":undo["version"],"approved":True}
            source.write_bytes(b"VALUE = 4\r\n")
            with self.assertRaises(ValueError):
                dispatch_dev(restore,plans)
            source.write_bytes(b"VALUE = 2\r\n")
            dispatch_dev(restore,plans)
            self.assertEqual(source.read_bytes(),b"VALUE = 1\r\n")

    def test_multi_file_developer_review_preview_and_apply(self):
        from developer_mode import developer_preview, dispatch_dev

        (self.root / ".git").mkdir()
        (self.root / "web").mkdir()
        (self.root / "app.py").write_text("VALUE = 1")
        html = self.root / "web" / "index.html"
        css = self.root / "web" / "styles.css"
        before_html = b'<main><h1>Before</h1><script>danger()</script></main>\n'
        before_css = b"h1 { color: black; }\n"
        html.write_bytes(before_html)
        css.write_bytes(before_css)
        plans = {}
        request = {"command":"dev_multi_context","planner":"gemini","task":"Update the two files",
                   "files":[{"file":"web/index.html","start":1,"end":1},
                            {"file":"web/styles.css","start":1,"end":1}]}
        proposal = {"summary":"Change heading and color","edits":[
            {"file":"web/index.html","replacement":'<main><h1 onload="danger()">After</h1><script>danger()</script></main>'},
            {"file":"web/styles.css","replacement":"h1 { color: blue; }"},
        ]}
        with patch.dict("os.environ",{"QUERYPILOT_DEV_ROOT":str(self.root)}), patch(
            "developer_mode.gemini_json",return_value=json.dumps(proposal)
        ) as planner:
            context = dispatch_dev(request,plans)
            planner.assert_not_called()
            plan_request = {**request,"command":"dev_multi_plan","context_id":context["context_id"]}
            with self.assertRaises(ValueError):
                dispatch_dev(plan_request,plans)
            review = dispatch_dev({**plan_request,"share_source":True},plans)
            self.assertIn("+h1 { color: blue; }",review["diff"])
            self.assertIn("web/index.html (proposed)",review["diff"])
            self.assertEqual(html.read_bytes(),before_html)
            apply = {"command":"dev_multi_apply","edit_id":review["edit_id"]}
            with self.assertRaises(ValueError):
                dispatch_dev(apply,plans)
            preview = developer_preview(review["edit_id"],plans)
            self.assertIn("<h1>After</h1>",preview)
            self.assertIn("color: blue",preview)
            self.assertNotIn("danger()",preview)
            self.assertEqual(css.read_bytes(),before_css)
            css.write_bytes(b"h1 { color: red; }\n")
            with self.assertRaises(ValueError):
                dispatch_dev({**apply,"approved":True},plans)
            self.assertEqual(html.read_bytes(),before_html)
            css.write_bytes(before_css)
            dispatch_dev({**apply,"approved":True},plans)
            self.assertIn(b"After",html.read_bytes())
            self.assertIn(b"blue",css.read_bytes())

        with patch.dict("os.environ",{"QUERYPILOT_DEV_ROOT":str(self.root)}), patch(
            "developer_mode.ollama_json",return_value=json.dumps(proposal)
        ):
            html.write_bytes(before_html)
            css.write_bytes(before_css)
            request["planner"] = "ollama"
            local_context = dispatch_dev(request,plans)
            local_plan = dispatch_dev({**request,"command":"dev_multi_plan",
                                       "context_id":local_context["context_id"]},plans)
            self.assertEqual(local_plan["status"],"review")
