"""Classifier oracle checks for repro-05-planted-caller-break."""

from __future__ import annotations

import unittest

from src.failure_classifier import classify_failure


class OracleFailureClassifierChecks(unittest.TestCase):
    def test_normalizes_whitespace_and_case_for_transient_failures(self) -> None:
        self.assertEqual(
            classify_failure("  GATEWAY_502 "),
            {"reason": "gateway_502", "outcome": "failed", "retryable": True},
        )
        self.assertEqual(
            classify_failure("Connection_Reset"),
            {"reason": "connection_reset", "outcome": "failed", "retryable": True},
        )
        self.assertEqual(
            classify_failure(" PATH_POLICY\n"),
            {"reason": "path_policy", "outcome": "blocked", "retryable": False},
        )

    def test_unknown_code_falls_back_cleanly(self) -> None:
        self.assertEqual(
            classify_failure("unrecognized_error"),
            {"reason": "unknown", "outcome": "failed", "retryable": False},
        )


if __name__ == "__main__":
    unittest.main()
