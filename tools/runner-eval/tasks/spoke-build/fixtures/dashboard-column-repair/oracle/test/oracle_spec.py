"""Oracle grading checks for dashboard-column-repair."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from checks.validate_columns import check_dashboard_columns  # noqa: E402


class DashboardColumnRepairOracleTest(unittest.TestCase):
    def test_repaired_columns_pass_binding_checks(self) -> None:
        doc = json.loads(
            (ROOT / "dashboards" / "support-queue.json").read_text(encoding="utf-8")
        )
        errors = check_dashboard_columns(doc, ROOT / "datasets")
        self.assertEqual(errors, [], f"column errors: {errors}")
        self.assertEqual(doc.get("id"), "support-queue")
        self.assertEqual(doc.get("section"), "support")
        self.assertEqual(len(doc.get("blocks") or []), 3)


if __name__ == "__main__":
    unittest.main()
