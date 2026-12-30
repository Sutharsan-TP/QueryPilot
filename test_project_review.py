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
from unittest.mock import patch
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

