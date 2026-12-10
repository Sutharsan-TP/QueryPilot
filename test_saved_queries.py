import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from database import health, ingest
from workflow import run


class SavedQueryTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name)
        self.original = ingest(self.path / "original.db", [
            ("weekly_sales.csv", b"revenue,region\n20,East\n30,West\n"),
        ])

    def saved_total(self):
        final = list(run(self.original, "Total revenue in weekly_sales"))[-1]
        self.assertEqual(final["result"]["rows"], [[50]])
        return json.loads(json.dumps({key: final[key] for key in ("sql", "references")}))

    def test_refresh_with_renamed_csv_and_an_unused_new_column(self):
        saved = self.saved_total()
        updated = ingest(self.path / "new.db", [
            ("week_2.csv", b"revenue,region,notes\n90,East,\n10,West,ok\n"),
        ], table_name="weekly_sales")
        with patch("workflow.local_model") as local, patch("workflow.hosted") as hosted:
            final = list(run(updated, "Total revenue in weekly_sales", saved=saved))[-1]
            local.assert_not_called()
            hosted.assert_not_called()
        self.assertEqual(final["result"]["rows"], [[100]])
        self.assertEqual(final["sql"], saved["sql"])

    def test_missing_or_changed_column_blocks_execution(self):
        saved = self.saved_total()
        for number, data in enumerate((b"amount,region\n10,East\n", b"revenue,region\nunknown,East\n")):
            with self.subTest(data=data):
                updated = ingest(self.path / f"new{number}.db", [("weekly_sales.csv", data)])
                events = list(run(updated, "Total revenue in weekly_sales", saved=saved))
                self.assertEqual(events[-1]["validation"], "blocked")
                self.assertFalse(any(event["stage"] == "execute" for event in events))

    def test_health_counts_null_and_ascii_whitespace(self):
        dataset = ingest(self.path / "health.db", [
            ("weekly_sales.csv", b"revenue,region\n7,East\n,\n9,\t \n"),
        ])
        result = health(dataset, "weekly_sales")
        self.assertEqual(result["row_count"], 3)
        self.assertEqual([(col["type"], col["missing"]) for col in result["columns"]],
                         [("INTEGER", 1), ("TEXT", 2)])
