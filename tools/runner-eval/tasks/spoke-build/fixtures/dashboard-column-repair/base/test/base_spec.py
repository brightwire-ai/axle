"""Baseline synthetic JSONL dataset test (passes on base)."""

from __future__ import annotations

import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class TicketsDatasetBaselineTest(unittest.TestCase):
    def test_tickets_sample_jsonl_is_valid_and_bounded(self) -> None:
        path = ROOT / "datasets" / "tickets_sample.jsonl"
        rows = [
            json.loads(line)
            for line in path.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        self.assertEqual(len(rows), 6)
        self.assertLessEqual(len(rows), 20)


if __name__ == "__main__":
    unittest.main()
