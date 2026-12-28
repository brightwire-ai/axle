"""Runner failure classifier (gold fix preserving caller contract)."""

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
    """Map an error code to {'reason', 'outcome', 'retryable'}."""
    normalized = (error_code or "").strip().lower()
    entry = KNOWN_FAILURES.get(normalized)
    if entry is None:
        return {
            "reason": "unknown",
            "outcome": "failed",
            "retryable": False,
        }
    reason, outcome, retryable = entry
    return {
        "reason": reason,
        "outcome": outcome,
        "retryable": retryable,
    }
