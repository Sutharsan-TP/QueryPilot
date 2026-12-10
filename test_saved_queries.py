import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from database import health, ingest, validate
from planner import seed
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

    def test_defined_metric_can_be_saved_and_refreshed_without_model(self):
        definition = {"table": "weekly_sales", "operation": "difference", "measure": "revenue",
                      "subtract": "refunds", "group": "region"}
        initial = ingest(self.path / "first_week.db", [
            ("weekly_sales.csv", b"revenue,refunds,region\n200,20,East\n80,5,West\n"),
        ])
        updated = ingest(self.path / "second_week.db", [
            ("second_week.csv", b"revenue,refunds,region\n300,10,East\n180,20,West\n"),
        ], table_name="weekly_sales")
        with patch("workflow.local_model") as local, patch("workflow.hosted") as hosted:
            first = list(run(initial, "Net revenue", metric=definition))[-1]
            self.assertEqual(first["result"]["rows"], [["East", 180], ["West", 75]])
            saved = {key: first[key] for key in ("sql", "references")}
            second = list(run(updated, "Net revenue", saved=saved))[-1]
            self.assertEqual(second["result"]["rows"], [["East", 290], ["West", 160]])
            local.assert_not_called()
            hosted.assert_not_called()

    def test_metric_rejects_nonnumeric_measure(self):
        metric = {"table": "weekly_sales", "operation": "sum", "measure": "region"}
        events = list(run(self.original, "Invalid metric", metric=metric))
        self.assertEqual(events[-1]["status"], "unsupported")
        self.assertFalse(any(event["stage"] == "execute" for event in events))

    def test_csv_preset_maps_renamed_columns_and_preserves_types(self):
        mapping = [
            {"source": "Sales amount", "target": "revenue", "type": "INTEGER"},
            {"source": "Territory", "target": "region", "type": "TEXT"},
        ]
        dataset = ingest(self.path / "preset.db", [
            ("this_week.csv", b"Territory,Sales amount\n1,120\n2,\n"),
        ], table_name="weekly_sales", mapping=mapping)
        self.assertTrue(dataset.metadata()["single_csv"])
        final = list(run(dataset, "Total revenue in weekly_sales", saved=self.saved_total()))[-1]
        self.assertEqual(final["result"]["rows"], [[120]])
        self.assertEqual({col["name"]: col["type"] for col in dataset.tables[0]["columns"]},
                         {"revenue": "INTEGER", "region": "TEXT"})

    def test_csv_preset_rejects_missing_columns_and_bad_numeric_values(self):
        mapping = [{"source": "Sales amount", "target": "revenue", "type": "INTEGER"}]
        for number, data in enumerate((b"Other column\n1\n", b"Sales amount\ninvalid\n")):
            with self.subTest(data=data), self.assertRaises(ValueError):
                ingest(self.path / f"invalid{number}.db", [("this_week.csv", data)],
                       table_name="weekly_sales", mapping=mapping)

    def test_followup_filters_before_top_n_and_uses_no_model(self):
        sales = seed(self.path / "sales.db")
        question = "Top 1 products by revenue"
        first = list(run(sales, question))[-1]
        self.assertEqual(first["result"]["rows"][0][0], "Monitor")
        saved = {key: first[key] for key in ("sql", "references")}
        with patch("workflow.hosted") as hosted, patch("workflow.local_model") as local:
            final = list(run(sales, question, saved=saved,
                             followup={"column": "region", "value": "South"}))[-1]
            hosted.assert_not_called()
            local.assert_not_called()
        self.assertEqual(final["result"]["rows"], [["Notes Pro", 270]])
        self.assertLess(final["sql"].index("WHERE"), final["sql"].index("GROUP BY"))

    def test_followup_preserves_existing_filter_with_quoted_value(self):
        source = ingest(self.path / "names.db", [
            ("regions.csv", b"region,score\nO'Reilly,12\nNorth,15\nO'Reilly,2\n"),
        ])
        question = "Sum of scores above ten"
        sql = "SELECT SUM(score) FROM regions WHERE score > 10;"
        saved = {"sql": sql, "references": validate(source, sql)}
        final = list(run(source, question, saved=saved,
                         followup={"column": "region", "value": "O'Reilly"}))[-1]
        self.assertEqual(final["result"]["rows"], [[12]])
