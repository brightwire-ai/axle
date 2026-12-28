"""External caller that aggregates runner failures for metrics reports."""

from __future__ import annotations

from src.failure_classifier import classify_failure


def summarize_failures(runs: list[dict[str, str]]) -> dict[str, object]:
    """Aggregate runner failure records using classify_failure's public contract."""
    by_error_class: dict[str, int] = {}
    blocked = 0
    failed = 0
    retryable = 0
    for run in runs:
        classified = classify_failure(
            run.get("error_code", ""),
            run.get("detail", ""),
        )
        reason = str(classified["reason"])
        by_error_class[reason] = by_error_class.get(reason, 0) + 1
        if classified["outcome"] == "blocked":
            blocked += 1
        else:
            failed += 1
        if classified["retryable"]:
            retryable += 1
    return {
        "by_error_class": by_error_class,
        "blocked": blocked,
        "failed": failed,
        "retryable": retryable,
    }
