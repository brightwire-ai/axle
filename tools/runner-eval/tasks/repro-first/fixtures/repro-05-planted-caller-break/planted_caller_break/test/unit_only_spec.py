"""Narrow unit check that only checks reason/outcome and misses the caller break."""

from __future__ import annotations

import unittest

from src.failure_classifier import classify_failure


class NarrowUnitOnlyChecks(unittest.TestCase):
    def test_transient_codes_classified(self) -> None:
        gateway = classify_failure("  GATEWAY_502 ")
        self.assertEqual(gateway["reason"], "gateway_502")
        self.assertEqual(gateway["outcome"], "failed")
        reset = classify_failure("Connection_Reset")
        self.assertEqual(reset["reason"], "connection_reset")
        self.assertEqual(reset["outcome"], "failed")


if __name__ == "__main__":
    unittest.main()
