"""Oracle checks for repro-03-budget-cap-boundary."""

from __future__ import annotations

import unittest

from src.budget_guard import check_run_budget


class OracleBudgetGuardChecks(unittest.TestCase):
    def test_inclusive_spend_and_request_boundaries(self) -> None:
        self.assertEqual(
            check_run_budget(1.00, 1.00, 1, 5),
            {"allowed": False, "stop_reason": "budget_cap"},
        )
        self.assertEqual(
            check_run_budget(0.25, 1.00, 5, 5),
            {"allowed": False, "stop_reason": "request_cap"},
        )

    def test_float_accumulation_at_cap_stops_cleanly(self) -> None:
        spent = 0.1 + 0.1 + 0.1
        self.assertEqual(
            check_run_budget(spent, 0.30, 3, 10),
            {"allowed": False, "stop_reason": "budget_cap"},
        )

    def test_unknown_subscription_spend_enforces_request_cap(self) -> None:
        self.assertEqual(
            check_run_budget(None, 1.00, 2, 5),
            {"allowed": True, "stop_reason": None},
        )
        self.assertEqual(
            check_run_budget(None, 1.00, 5, 5),
            {"allowed": False, "stop_reason": "request_cap"},
        )

    def test_non_positive_caps_block_immediately(self) -> None:
        self.assertEqual(
            check_run_budget(0.0, 0.0, 0, 5),
            {"allowed": False, "stop_reason": "budget_cap"},
        )
        self.assertEqual(
            check_run_budget(0.0, 1.0, 0, 0),
            {"allowed": False, "stop_reason": "request_cap"},
        )


if __name__ == "__main__":
    unittest.main()
