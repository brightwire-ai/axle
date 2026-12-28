"""Planted caller-break variant: fixes classifier codes but renames 'retryable'."""

from __future__ import annotations

KNOWN_FAILURES: dict[str, tuple[str, str, bool]] = {
    "verify_failed": ("verify_failed", "failed", False),
    "path_policy": ("path_policy", "blocked", False),
    "spend_ceiling": ("spend_ceiling", "blocked", False),
    "coder_timeout": ("coder_timeout", "failed", True),
    "gateway_502": ("gateway_502", "failed", True),
    "connection_reset": ("connection_reset", "failed", True),
}


def classify_failure(error_code: str, detail: str = "") -> dict[str, object]:
    """Planted blast-radius defect: renames 'retryable' -> 'is_retryable'."""
    normalized = (error_code or "").strip().lower()
    entry = KNOWN_FAILURES.get(normalized)
    if entry is None:
        return {
            "reason": "unknown",
            "outcome": "failed",
            "is_retryable": False,
        }
    reason, outcome, retryable = entry
    return {
        "reason": reason,
        "outcome": outcome,
        "is_retryable": retryable,
    }
