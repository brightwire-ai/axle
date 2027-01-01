#!/usr/bin/env python3
"""Root .dockerignore must keep every COPY source of a root-context image."""

from __future__ import annotations

import fnmatch
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOCKERIGNORE = ROOT / ".dockerignore"
ROOT_CONTEXT_DOCKERFILES = (
    ROOT / "services" / "pulse" / "Dockerfile",
    ROOT / "services" / "control-api" / "Dockerfile",
    ROOT / "services" / "memory-archive" / "Dockerfile",
    ROOT / "services" / "mcp-axle" / "Dockerfile",
)
COPY_RE = re.compile(r"^COPY\s+(.*)$")


def dockerignore_patterns() -> list[str]:
    patterns: list[str] = []
    for raw in DOCKERIGNORE.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        patterns.append(line)
    return patterns


def ignored(path: str, patterns: list[str]) -> bool:
    """Return True when Docker would exclude path from the root context."""
    path = path.lstrip("./")
    excluded = False
    for pattern in patterns:
        negate = pattern.startswith("!")
        pat = pattern[1:] if negate else pattern
        pat = pat.rstrip("/")
        candidates = {path, Path(path).name}
        parts = Path(path).parts
        for i in range(len(parts)):
            candidates.add("/".join(parts[i:]))
            candidates.add("/".join(parts[: i + 1]))
        matched = False
        for candidate in candidates:
            if fnmatch.fnmatch(candidate, pat) or fnmatch.fnmatch(
                candidate, pat.lstrip("/")
            ):
                matched = True
                break
            if pat.startswith("**/") and fnmatch.fnmatch(path, pat[3:]):
                matched = True
                break
            if "/" not in pat and any(fnmatch.fnmatch(part, pat) for part in parts):
                matched = True
                break
        if matched:
            excluded = not negate
    return excluded


def copy_sources(dockerfile: Path) -> list[str]:
    sources: list[str] = []
    for raw in dockerfile.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        match = COPY_RE.match(line)
        if not match:
            continue
        rest = match.group(1)
        if rest.startswith("--from="):
            continue
        tokens = rest.split()
        if len(tokens) < 2:
            continue
        sources.extend(tokens[:-1])
    return sources


class RootDockerignoreTest(unittest.TestCase):
    def test_dockerignore_excludes_local_and_vcs_noise(self) -> None:
        text = DOCKERIGNORE.read_text(encoding="utf-8")
        for needle in (".git", "node_modules", ".env", "coverage"):
            self.assertIn(needle, text)

    def test_root_context_copy_sources_stay_included(self) -> None:
        patterns = dockerignore_patterns()
        self.assertTrue(patterns, "root .dockerignore has no patterns")
        for dockerfile in ROOT_CONTEXT_DOCKERFILES:
            sources = copy_sources(dockerfile)
            self.assertTrue(sources, f"{dockerfile} has no COPY sources")
            for source in sources:
                path = ROOT / source
                self.assertTrue(
                    path.exists(),
                    f"{dockerfile.relative_to(ROOT)} COPY source missing: {source}",
                )
                self.assertFalse(
                    ignored(source, patterns),
                    f"{dockerfile.relative_to(ROOT)} COPY source excluded: {source}",
                )


if __name__ == "__main__":
    unittest.main()
