"""Scope owns glob matcher (gold fix)."""

from __future__ import annotations

import posixpath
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


def _normalize_repo_path(path: str) -> str | None:
    if not path or not path.strip():
        return None
    raw = path.replace("\\", "/")
    if raw.startswith("/"):
        return None
    parts = [segment for segment in raw.split("/") if segment not in ("", ".")]
    if not parts or ".." in parts:
        return None
    normalized = posixpath.normpath("/".join(parts))
    if normalized in ("", ".") or normalized.startswith("../") or normalized == "..":
        return None
    return normalized


def is_within_owns(path: str, owns: list[str]) -> bool:
    """Return True when a safe repo-relative path matches at least one owns glob."""
    normalized = _normalize_repo_path(path)
    if normalized is None:
        return False
    return any(
        glob_to_regex(pattern).search(normalized) is not None for pattern in owns
    )
