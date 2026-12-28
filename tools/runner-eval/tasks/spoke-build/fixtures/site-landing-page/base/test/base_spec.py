"""Baseline catalog fixture test (passes on base)."""

from __future__ import annotations

import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class CatalogBaselineTest(unittest.TestCase):
    def test_catalog_sample_json_is_valid_and_bounded(self) -> None:
        items = json.loads(
            (ROOT / "site" / "data" / "catalog_sample.json").read_text(encoding="utf-8")
        )
        self.assertEqual(len(items), 5)
        self.assertLessEqual(len(items), 20)


if __name__ == "__main__":
    unittest.main()
