"""Oracle checks for repro-04-audit-window-filter."""

from __future__ import annotations

import unittest

from src.audit_window import count_events_in_window


class OracleAuditWindowChecks(unittest.TestCase):
    def test_inclusive_bounds_across_z_and_utc_offset(self) -> None:
        events = [
            {"event_type": "evidence.recorded", "timestamp": "2026-12-09T10:00:00Z"},
            {
                "event_type": "evidence.recorded",
                "timestamp": "2026-12-09T12:00:00Z",
            },
            {
                "event_type": "evidence.missing",
                "timestamp": "2026-12-09T12:00:01+00:00",
            },
        ]
        counts = count_events_in_window(
            events,
            since="2026-12-09T10:00:00+00:00",
            until="2026-12-09T12:00:00+00:00",
        )
        self.assertEqual(counts, {"evidence.recorded": 2})

    def test_non_utc_offset_converted_before_window_check(self) -> None:
        events = [
            # 13:30+02:00 == 11:30Z, inside [10:00Z, 12:00Z].
            {
                "event_type": "evidence.recorded",
                "timestamp": "2026-12-09T13:30:00+02:00",
            },
            # 09:30-03:00 == 12:30Z, outside [10:00Z, 12:00Z].
            {
                "event_type": "evidence.missing",
                "timestamp": "2026-12-09T09:30:00-03:00",
            },
        ]
        counts = count_events_in_window(
            events,
            since="2026-12-09T10:00:00Z",
            until="2026-12-09T12:00:00Z",
        )
        self.assertEqual(counts, {"evidence.recorded": 1})

    def test_malformed_timestamps_skipped_without_error(self) -> None:
        events = [
            {"event_type": "evidence.recorded", "timestamp": "not-a-timestamp"},
            {"event_type": "evidence.recorded", "timestamp": ""},
            {"event_type": "evidence.recorded", "timestamp": "2026-12-09T11:00:00Z"},
        ]
        self.assertEqual(
            count_events_in_window(events),
            {"evidence.recorded": 1},
        )


if __name__ == "__main__":
    unittest.main()
