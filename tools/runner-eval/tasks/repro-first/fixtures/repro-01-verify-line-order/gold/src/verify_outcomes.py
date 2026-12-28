"""Summarize per-line VERIFY command outcomes (gold fix)."""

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
    """Return one outcome ('pass', 'fail', 'not-run') per VERIFY line in order."""
    outcomes: list[str] = []
    halted = False
    for line in lines:
        if halted or not is_runnable_line(line):
            outcomes.append("not-run")
            continue
        passed = results.get(line)
        if passed is True:
            outcomes.append("pass")
        elif passed is False:
            outcomes.append("fail")
            halted = True
        else:
            outcomes.append("not-run")
    return outcomes
