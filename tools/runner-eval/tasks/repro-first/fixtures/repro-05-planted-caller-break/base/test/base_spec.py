"""Baseline checks that pass on the buggy base fixture."""

from __future__ import annotations

import unittest

from src.failure_classifier import classify_failure
from src.report_aggregator import summarize_failures


class BaseFailureClassifierChecks(unittest.TestCase):
    def test_existing_known_codes(self) -> None:
        self.assertEqual(
            classify_failure("verify_failed"),
            {"reason": "verify_failed", "outcome": "failed", "retryable": False},
        )
        self.assertEqual(
            classify_failure("path_policy"),
            {"reason": "path_policy", "outcome": "blocked", "retryable": False},
        )

    def test_report_aggregator_with_existing_codes(self) -> None:
        summary = summarize_failures(
            [
                {"error_code": "verify_failed"},
                {"error_code": "path_policy"},
                {"error_code": "coder_timeout"},
            ]
        )
        self.assertEqual(summary["blocked"], 1)
        self.assertEqual(summary["failed"], 2)
        self.assertEqual(summary["retryable"], 1)


if __name__ == "__main__":
    unittest.main()
