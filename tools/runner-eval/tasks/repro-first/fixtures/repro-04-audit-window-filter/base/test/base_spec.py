"""Baseline checks that pass on the buggy base fixture."""

from __future__ import annotations

import unittest

from src.audit_window import count_events_in_window


class BaseAuditWindowChecks(unittest.TestCase):
    def test_counts_events_strictly_inside_z_window(self) -> None:
        events = [
            {"event_type": "evidence.recorded", "timestamp": "2026-12-09T10:00:00Z"},
            {"event_type": "evidence.recorded", "timestamp": "2026-12-09T11:00:00Z"},
            {"event_type": "evidence.missing", "timestamp": "2026-12-09T15:00:00Z"},
        ]
        counts = count_events_in_window(
            events,
            since="2026-12-09T09:00:00Z",
            until="2026-12-09T12:00:00Z",
        )
        self.assertEqual(counts, {"evidence.recorded": 2})


if __name__ == "__main__":
    unittest.main()
