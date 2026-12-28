"""Oracle checks for repro-01-verify-line-order."""

from __future__ import annotations

import unittest

from src.verify_outcomes import summarize_verify_outcomes


class OracleVerifyOutcomesChecks(unittest.TestCase):
    def test_preserves_input_order_with_prose_lines(self) -> None:
        lines = [
            "python3 -m unittest",
            "Check that no stray temp files remain.",
            "make lint",
        ]
        results = {
            "python3 -m unittest": True,
            "make lint": True,
        }
        self.assertEqual(
            summarize_verify_outcomes(lines, results),
            ["pass", "not-run", "pass"],
        )

    def test_marks_lines_after_first_failure_as_not_run(self) -> None:
        lines = [
            "make lint",
            "npm test",
            "python3 -m unittest",
            "Reviewers confirm the diff is minimal.",
        ]
        results = {
            "make lint": True,
            "npm test": False,
            "python3 -m unittest": True,
        }
        self.assertEqual(
            summarize_verify_outcomes(lines, results),
            ["pass", "fail", "not-run", "not-run"],
        )

    def test_prose_line_before_command_does_not_halt_execution(self) -> None:
        lines = [
            "Confirm clean working tree.",
            "node --test",
            "bash scripts/smoke.sh",
        ]
        results = {
            "node --test": False,
            "bash scripts/smoke.sh": True,
        }
        self.assertEqual(
            summarize_verify_outcomes(lines, results),
            ["not-run", "fail", "not-run"],
        )


if __name__ == "__main__":
    unittest.main()
