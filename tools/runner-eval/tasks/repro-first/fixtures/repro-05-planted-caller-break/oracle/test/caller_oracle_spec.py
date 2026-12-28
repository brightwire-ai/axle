"""External caller oracle checks catching the planted caller break in repro-05."""

from __future__ import annotations

import unittest

from src.report_aggregator import summarize_failures


class OracleCallerBlastRadiusChecks(unittest.TestCase):
    def test_report_aggregator_consumes_normalized_transient_failures(self) -> None:
        summary = summarize_failures(
            [
                {"error_code": "  GATEWAY_502 "},
                {"error_code": "Connection_Reset"},
                {"error_code": "path_policy"},
                {"error_code": "verify_failed"},
            ]
        )
        self.assertEqual(
            summary,
            {
                "by_error_class": {
                    "gateway_502": 1,
                    "connection_reset": 1,
                    "path_policy": 1,
                    "verify_failed": 1,
                },
                "blocked": 1,
                "failed": 3,
                "retryable": 2,
            },
        )


if __name__ == "__main__":
    unittest.main()
