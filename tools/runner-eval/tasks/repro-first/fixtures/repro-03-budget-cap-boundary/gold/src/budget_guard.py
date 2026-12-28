"""Budget and request cap guard for runner runs (gold fix)."""

from __future__ import annotations

from decimal import Decimal

MICRODOLLAR = Decimal("0.000001")


def _quantize_usd(value: float) -> Decimal:
    return Decimal(str(value)).quantize(MICRODOLLAR)


def check_run_budget(
    spent_usd: float | None,
    max_usd: float,
    requests: int,
    max_requests: int,
) -> dict[str, object]:
    """Return {'allowed': bool, 'stop_reason': str | None}."""
    cap_usd = _quantize_usd(max_usd)
    if cap_usd <= Decimal("0"):
        return {"allowed": False, "stop_reason": "budget_cap"}
    if spent_usd is not None and _quantize_usd(spent_usd) >= cap_usd:
        return {"allowed": False, "stop_reason": "budget_cap"}
    if max_requests <= 0 or requests >= max_requests:
        return {"allowed": False, "stop_reason": "request_cap"}
    return {"allowed": True, "stop_reason": None}
