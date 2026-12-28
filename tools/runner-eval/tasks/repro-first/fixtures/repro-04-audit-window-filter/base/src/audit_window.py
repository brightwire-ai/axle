"""Audit event window counter (buggy base fixture)."""

from __future__ import annotations


def count_events_in_window(
    events: list[dict[str, str]],
    since: str | None = None,
    until: str | None = None,
) -> dict[str, int]:
    """Count events by event_type within an optional [since, until] window."""
    # Bug 1: raw string comparison breaks across 'Z', '+00:00', and non-UTC offsets.
    # Bug 2: strict '<' on until drops events at the exact upper boundary.
    counts: dict[str, int] = {}
    for event in events:
        ts = event.get("timestamp")
        event_type = event.get("event_type")
        if not ts or not event_type:
            continue
        if since is not None and ts < since:
            continue
        if until is not None and not (ts < until):
            continue
        counts[event_type] = counts.get(event_type, 0) + 1
    return counts
