import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from database import ingest
from investigations import investigate
from planner import seed


class InvestigationTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name)
        self.dataset = seed(self.path / "sales.db")
        self.options = dict(table="sales", date="order_date", group="region",
                            measure="revenue", before="2026-07", after="2026-08")

    def test_sample_reconciles_and_simulates(self):
        report = investigate(self.dataset, self.options)
        self.assertEqual(report["totals"], [835, 1185])
        self.assertEqual(sum(g["delta"] for g in report["groups"]), 350)
        driver = report["groups"][0]
        self.assertEqual((driver["label"], driver["delta"], driver["remaining"]), ("North", -270, 620))

    def test_added_removed_and_null_group(self):
        table = ingest(self.path / "groups.db", [("sales.csv",
            b"order_date,region,revenue\n2026-07-01,A,3\n2026-08-01,,8\n2026-08-02,B,6")])
        report = investigate(table, self.options)
        self.assertEqual(report["change"], 11)
        self.assertEqual({g["label"]: g["delta"] for g in report["groups"]}, {None: 8, "A": -3, "B": 6})

    def test_empty_month_and_bad_fields(self):
        for changes in [dict(after="2027-01"), dict(group="unknown"), dict(measure="region"),
                        dict(before="2026-09")]:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                investigate(self.dataset, self.options | changes)

    def test_count_and_missing_measure(self):
        table = ingest(self.path / "missing.db", [("sales.csv",
            b"order_date,region,revenue\n2026-07-01,A,3\n2026-08-01,A,")])
        with self.assertRaisesRegex(ValueError, "missing"):
            investigate(table, self.options)
        report = investigate(table, self.options | {"measure": ""})
        self.assertEqual(report["change"], 0)
