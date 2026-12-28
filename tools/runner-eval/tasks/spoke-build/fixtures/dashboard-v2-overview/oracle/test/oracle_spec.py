"""Oracle grading checks for dashboard-v2-overview."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from checks.validate_dashboard import validate_dashboard  # noqa: E402


class DashboardOverviewOracleTest(unittest.TestCase):
    def test_dashboard_v2_overview_passes_schema_columns_and_no_embeds(self) -> None:
        doc_path = ROOT / "dashboards" / "orders-overview.json"
        doc = json.loads(doc_path.read_text(encoding="utf-8"))
        errors = validate_dashboard(doc, ROOT / "datasets")
        self.assertEqual(errors, [], f"validation errors: {errors}")
        self.assertEqual(doc.get("visibility"), "shared")
        block_types = {b.get("type") for b in doc.get("blocks") or []}
        self.assertTrue(
            {"kpis", "chart", "table"}.issubset(block_types),
            f"expected kpis, chart, and table blocks; got {block_types}",
        )
        self.assertNotIn("embed", block_types)


if __name__ == "__main__":
    unittest.main()
