"""Audit event window counter (gold fix)."""

from __future__ import annotations

from datetime import UTC, datetime


def _parse_utc(value: str | None) -> datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    raw = value.strip()
    if raw.endswith("Z") or raw.endswith("z"):
        raw = raw[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(raw)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC)


def count_events_in_window(
    events: list[dict[str, str]],
    since: str | None = None,
    until: str | None = None,
) -> dict[str, int]:
    """Count valid events by event_type within an optional inclusive [since, until] UTC window."""
    lower = _parse_utc(since) if since is not None else None
    upper = _parse_utc(until) if until is not None else None
    counts: dict[str, int] = {}
    for event in events:
        event_type = event.get("event_type")
        parsed = _parse_utc(event.get("timestamp"))
        if not event_type or parsed is None:
            continue
        if lower is not None and parsed < lower:
            continue
        if upper is not None and parsed > upper:
            continue
        counts[event_type] = counts.get(event_type, 0) + 1
    return counts
