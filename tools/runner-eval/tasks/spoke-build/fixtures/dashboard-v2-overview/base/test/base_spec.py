"""Baseline dataset integrity check (passes on base)."""

from __future__ import annotations

import csv
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class DatasetBaselineTest(unittest.TestCase):
    def test_synthetic_dataset_present_and_bounded(self) -> None:
        csv_path = ROOT / "datasets" / "orders_sample.csv"
        with csv_path.open(encoding="utf-8") as fh:
            rows = list(csv.DictReader(fh))
        self.assertEqual(len(rows), 8)
        self.assertLessEqual(len(rows), 20)


if __name__ == "__main__":
    unittest.main()
