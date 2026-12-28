"""Budget and request cap guard for runner runs (buggy base fixture)."""

from __future__ import annotations


def check_run_budget(
    spent_usd: float | None,
    max_usd: float,
    requests: int,
    max_requests: int,
) -> dict[str, object]:
    """Return {'allowed': bool, 'stop_reason': str | None}."""
    # Bug 1: crashes with TypeError when spent_usd is None (subscription run).
    # Bug 2: strict '>' allows an extra request at the exact cap boundary.
    if spent_usd > max_usd:
        return {"allowed": False, "stop_reason": "budget_cap"}
    if requests > max_requests:
        return {"allowed": False, "stop_reason": "request_cap"}
    return {"allowed": True, "stop_reason": None}
