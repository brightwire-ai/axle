"""Scope owns glob matcher (buggy base fixture)."""

from __future__ import annotations

import re


def glob_to_regex(glob: str) -> re.Pattern[str]:
    out: list[str] = []
    i = 0
    while i < len(glob):
        c = glob[i]
        if c == "*" and i + 1 < len(glob) and glob[i + 1] == "*":
            if i + 2 < len(glob) and glob[i + 2] == "/":
                out.append("(?:.*/)?")
                i += 3
            else:
                out.append(".*")
                i += 2
        elif c == "*":
            out.append("[^/]*")
            i += 1
        else:
            out.append(re.escape(c))
            i += 1
    return re.compile("^" + "".join(out) + "$")


def is_within_owns(path: str, owns: list[str]) -> bool:
    """Return True when path matches at least one allowed owns glob."""
    # Bug: does not reject leading slashes, empty paths, or '..' traversal segments.
    normalized = path.replace("\\", "/")
    return any(
        glob_to_regex(pattern).search(normalized) is not None for pattern in owns
    )
