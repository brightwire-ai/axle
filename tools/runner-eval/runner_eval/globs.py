"""The runner's glob dialect (services/runner/src/llm.mjs globToRegExp)."""

from __future__ import annotations

import re

_cache: dict[str, re.Pattern[str]] = {}


def glob_to_regexp(glob: str) -> re.Pattern[str]:
    hit = _cache.get(glob)
    if hit is not None:
        return hit
    out = []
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
    compiled = re.compile("^" + "".join(out) + "$")
    _cache[glob] = compiled
    return compiled


def matches_glob(path: str, glob: str) -> bool:
    return glob_to_regexp(glob).search(path.replace("\\", "/")) is not None


def outside_owns(files: list[str], owns: list[str]) -> list[str]:
    return [f for f in files if not any(matches_glob(f, g) for g in owns)]
