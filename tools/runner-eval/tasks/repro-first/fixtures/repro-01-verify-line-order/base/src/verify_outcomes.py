"""Summarize per-line VERIFY command outcomes (buggy base fixture)."""

from __future__ import annotations

RUNNABLE_PREFIXES = frozenset(
    {"node", "npm", "python3", "pytest", "make", "bash", "sh", "go"}
)


def is_runnable_line(line: str) -> bool:
    tokens = line.strip().split()
    if not tokens:
        return False
    return tokens[0].lower() in RUNNABLE_PREFIXES


def summarize_verify_outcomes(lines: list[str], results: dict[str, bool]) -> list[str]:
    """Return one outcome ('pass', 'fail', 'not-run') per VERIFY line."""
    # Bug 1: iterates over sorted keys of results instead of preserving input `lines` order.
    # Bug 2: does not mark lines after the first failure as 'not-run'.
    outcomes: list[str] = []
    for line in sorted(lines):
        if not is_runnable_line(line):
            outcomes.append("not-run")
            continue
        passed = results.get(line)
        if passed is True:
            outcomes.append("pass")
        elif passed is False:
            outcomes.append("fail")
        else:
            outcomes.append("not-run")
    return outcomes
