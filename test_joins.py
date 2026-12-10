from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from database import ingest
from joins import check_join
from workflow import run


FIXTURES = Path(__file__).with_name("evaluation") / "fixtures"
CREWS = (FIXTURES / "crews.csv").read_bytes()
ORDERS = (FIXTURES / "work_orders.csv").read_bytes()
JOIN = {
    "left": "work_orders", "right": "crews", "left_key": "crew_id", "right_key": "crew_id",
    "group": "crew_name", "measure": "labor_hours", "kind": "left",
}


class JoinTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name)

    def load(self, name, crews=CREWS, orders=ORDERS):
        return ingest(self.path / name, [("crews.csv", crews), ("work_orders.csv", orders)])

    def test_sudhu_fixtures_and_grouped_hours(self):
        data = self.load("original.db")
        _, stats = check_join(data, JOIN, include_examples=True)
        self.assertEqual(stats, {"total": 8, "unmatched": 0, "duplicate": 0, "extra_rows": 0})
        with patch("workflow.local_model") as local, patch("workflow.hosted") as hosted:
            final = list(run(data, "Hours by crew", join=JOIN))[-1]
            local.assert_not_called()
            hosted.assert_not_called()
        self.assertEqual(final["join"], JOIN)
        self.assertEqual(final["result"]["rows"], [["Juniper", 13], ["Cedar", 9], ["Maple", 8], ["Birch", 6]])

    def test_duplicate_lookup_blocks_new_and_saved_join(self):
        first = list(run(self.load("original.db"), "Hours by crew", join=JOIN))[-1]
        saved = {key: first[key] for key in ("sql", "references")}
        data = self.load("duplicate.db", crews=CREWS.rstrip() + b"\n101,Duplicate,North\n")
        _, stats = check_join(data, JOIN)
        self.assertEqual((stats["duplicate"], stats["extra_rows"]), (3, 3))
        for previously_saved in (None, saved):
            events = list(run(data, "Hours by crew", saved=previously_saved, join=JOIN))
            self.assertEqual(events[-1]["status"], "rejected")
            self.assertFalse(any(event["stage"] == "execute" for event in events))

    def test_unmatched_keys_and_join_type(self):
        data = self.load("unmatched.db", orders=ORDERS.rstrip() + b"\n9,999,open,4,2026-11-04\n")
        _, stats = check_join(data, JOIN, include_examples=True)
        self.assertEqual(stats["unmatched"], 1)
        self.assertEqual(stats["examples"]["rows"], [[999, 1]])
        left = list(run(data, "Hours by crew", join=JOIN))[-1]
        inner = list(run(data, "Hours by crew", join={**JOIN, "kind": "inner"}))[-1]
        self.assertIn([None, 4], left["result"]["rows"])
        self.assertNotIn([None, 4], inner["result"]["rows"])
