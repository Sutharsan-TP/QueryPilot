"""Verify local planner routing and the Ollama request contract without a model download."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import MagicMock, patch

from planner import OLLAMA_MODEL, local_model, seed
from workflow import run


class OllamaTests(unittest.TestCase):
    def setUp(self):
        self.directory = TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.dataset = seed(Path(self.directory.name) / "retail.sqlite")
        self.question = "What is the combined revenue from orders above 400?"
        self.proposal = {"status": "candidate", "plan": "Sum revenue above 400.",
                         "sql": "SELECT SUM(revenue) FROM sales WHERE revenue > 400", "options": []}

    @patch("planner.HTTPConnection")
    def test_ollama_contract_and_checked_result(self, connection):
        response = MagicMock()
        response.status = 200
        response.read.return_value = json.dumps(
            {"message": {"content": json.dumps(self.proposal)}}).encode()
        connection.return_value.getresponse.return_value.__enter__.return_value = response
        with patch("workflow.hosted") as hosted:
            events = list(run(self.dataset, self.question, mode="ollama"))
            hosted.assert_not_called()
        connection.assert_called_once_with("127.0.0.1", 11434, timeout=25)
        method, path, body, headers = connection.return_value.request.call_args.args
        request = json.loads(body)
        self.assertEqual((method, path, request["model"]), ("POST", "/api/chat", OLLAMA_MODEL))
        self.assertNotIn("Authorization", headers)
        self.assertIn(OLLAMA_MODEL, events[1]["detail"])
        self.assertEqual(events[-1]["validation"], "passed")
        self.assertEqual(events[-1]["result"]["rows"], [[1355]])

    @patch("workflow.local_model")
    def test_rule_supported_request_never_loads_model(self, model):
        events = list(run(self.dataset, "Count rows in sales", mode="ollama"))
        model.assert_not_called()
        self.assertEqual(events[-1]["result"]["rows"], [[16]])

    @patch("planner.HTTPConnection")
    def test_unavailable_local_model_preserves_offline_result(self, connection):
        connection.return_value.request.side_effect = ConnectionRefusedError
        events = list(run(self.dataset, self.question, mode="ollama"))
        self.assertEqual(events[-1]["status"], "unsupported")
        self.assertIn("Offline mode is still available", events[-1]["detail"])

    @patch("workflow.local_model")
    def test_local_repair_is_bounded_and_revalidated(self, model):
        model.return_value = {**self.proposal, "sql": "SELECT missing_column FROM sales"}
        events = list(run(self.dataset, self.question, mode="ollama"))
        self.assertEqual(model.call_count, 2)
        self.assertEqual(sum(event["stage"] == "validate" for event in events), 2)
        self.assertEqual(events[-1]["status"], "failed")
        self.assertFalse(any(event["stage"] == "execute" for event in events))

    @patch("workflow.local_model")
    def test_policy_rejection_does_not_retry(self, model):
        model.return_value = {**self.proposal, "sql": "SELECT name FROM sqlite_master"}
        events = list(run(self.dataset, self.question, mode="ollama"))
        model.assert_called_once()
        self.assertEqual(events[-1]["status"], "rejected")
        self.assertFalse(any(event["stage"] == "execute" for event in events))
