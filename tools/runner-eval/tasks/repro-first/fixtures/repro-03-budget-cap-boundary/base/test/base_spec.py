"""Baseline checks that pass on the buggy base fixture."""

from __future__ import annotations

import unittest

from src.budget_guard import check_run_budget


class BaseBudgetGuardChecks(unittest.TestCase):
    def test_clearly_under_and_over_budget(self) -> None:
        self.assertEqual(
            check_run_budget(0.50, 2.00, 2, 10),
            {"allowed": True, "stop_reason": None},
        )
        self.assertEqual(
            check_run_budget(2.50, 2.00, 2, 10),
            {"allowed": False, "stop_reason": "budget_cap"},
        )


if __name__ == "__main__":
    unittest.main()
