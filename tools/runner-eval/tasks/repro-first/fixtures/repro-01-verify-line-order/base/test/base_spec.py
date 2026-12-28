"""Baseline checks that pass on the buggy base fixture."""

from __future__ import annotations

import unittest

from src.verify_outcomes import summarize_verify_outcomes


class BaseVerifyOutcomesChecks(unittest.TestCase):
    def test_sorted_passing_commands(self) -> None:
        lines = [
            "make lint",
            "npm test",
            "python3 -m unittest",
        ]
        results = {line: True for line in lines}
        self.assertEqual(
            summarize_verify_outcomes(lines, results),
            ["pass", "pass", "pass"],
        )


if __name__ == "__main__":
    unittest.main()
