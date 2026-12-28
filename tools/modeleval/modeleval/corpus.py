"""Reject filters for turning merged pull requests into coding tasks (plan Section 4.2 step 2).

Salvaged from the legacy `tracks/private_pr/corpus.py` and tightened for Axle's repositories:

* must touch at least one test file (the hidden tests);
* at most `max_nontest_lines` changed lines outside tests (default 400);
* at most two components (`services/<x>`, `charts/<x>`, `modules/<x>`, `plugins/<x>`, `tools/<x>`):
  a service and its chart is one change (the common axle shape); three components is two tasks' worth
  of change and rarely has one brief;
* not docs-only, not lockfile-only, not a values-only fleet change;
* not authored by dependency or release automation (Axle's own agent bot is allowed: those PRs are the
  point).

`reject_reasons` returns every reason so a builder can report why the yield is what it is.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping
from typing import Any

__all__ = [
    "DEFAULTS",
    "is_test_path",
    "is_doc_path",
    "component_of",
    "reject_reasons",
    "should_keep",
]

DEFAULTS = {
    "max_nontest_lines": 400,
    "max_components": 2,
    "min_test_files": 1,
    "max_files_changed": 40,
}

_TEST_PATH_RE = re.compile(
    r"(^|/)(tests?|spec|__tests__)/|(_test|test_|_spec|spec_)\.[^./]+$|\.test\.|\.spec\.",
    re.IGNORECASE,
)
_DOC_EXT = (".md", ".mdx", ".rst", ".txt", ".adoc")
_LOCKFILES = {
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "poetry.lock",
    "go.sum",
    "uv.lock",
}
_COMPONENT_ROOTS = ("services", "charts", "modules", "plugins", "tools", "terraform")
_AUTOMATION_AUTHORS = (
    "dependabot",
    "renovate",
    "github-actions",
    "release-drafter",
    "semantic-release",
    "stale[bot]",
    "codecov",
    "snyk",
)


def is_test_path(path: str) -> bool:
    return bool(_TEST_PATH_RE.search(path.replace("\\", "/")))


def is_doc_path(path: str) -> bool:
    p = path.replace("\\", "/").lower()
    base = p.rsplit("/", 1)[-1]
    if p.startswith("docs/") or "/docs/" in f"/{p}":
        return True
    if base.startswith("readme") or base in {"license", "licence", "changelog"}:
        return True
    return any(base.endswith(ext) for ext in _DOC_EXT) and not is_test_path(p)


def component_of(path: str) -> str | None:
    parts = path.replace("\\", "/").strip("/").split("/")
    if len(parts) >= 2 and parts[0] in _COMPONENT_ROOTS:
        return f"{parts[0]}/{parts[1]}"
    return None


def _is_automation(author: str) -> bool:
    a = (author or "").lower()
    return any(m in a for m in _AUTOMATION_AUTHORS)


def reject_reasons(pr: Mapping[str, Any], **thresholds: Any) -> list[str]:
    """`pr` fields: files (list of {path, additions, deletions} or plain paths), author, title, labels,
    merged (bool), additions/deletions (optional totals)."""
    t = {**DEFAULTS, **thresholds}
    reasons: list[str] = []
    if pr.get("merged") is False:
        reasons.append("not_merged")
    if _is_automation(str(pr.get("author") or "")):
        reasons.append("automation_author")

    files: list[dict[str, Any]] = []
    for f in pr.get("files") or []:
        files.append(
            {"path": f, "additions": 0, "deletions": 0}
            if isinstance(f, str)
            else dict(f)
        )
    paths = [f["path"] for f in files]
    if not paths:
        reasons.append("no_files")
        return reasons

    test_paths = [p for p in paths if is_test_path(p)]
    if len(test_paths) < t["min_test_files"]:
        reasons.append("no_tests")
    code_paths = [
        p
        for p in paths
        if not is_test_path(p)
        and not is_doc_path(p)
        and p.rsplit("/", 1)[-1] not in _LOCKFILES
    ]
    if not code_paths:
        reasons.append("docs_or_tests_only")
    if len(paths) > t["max_files_changed"]:
        reasons.append(f"too_many_files:{len(paths)}>{t['max_files_changed']}")

    nontest_lines = sum(
        int(f.get("additions") or 0) + int(f.get("deletions") or 0)
        for f in files
        if not is_test_path(f["path"])
    )
    if nontest_lines > t["max_nontest_lines"]:
        reasons.append(f"too_large:{nontest_lines}>{t['max_nontest_lines']}")

    components = {c for c in (component_of(p) for p in code_paths) if c}
    if len(components) > t["max_components"]:
        reasons.append(f"multi_component:{','.join(sorted(components))}")

    if (
        all(p.endswith((".yaml", ".yml")) for p in code_paths)
        and code_paths
        and not any(component_of(p) for p in code_paths)
    ):
        reasons.append("values_only")
    return reasons


def should_keep(pr: Mapping[str, Any], **thresholds: Any) -> bool:
    return not reject_reasons(pr, **thresholds)


def summarize(prs: Iterable[Mapping[str, Any]], **thresholds: Any) -> dict[str, int]:
    """Yield report: how many PRs each reason removed (a PR counts under every reason it hit)."""
    out: dict[str, int] = {"kept": 0, "total": 0}
    for pr in prs:
        out["total"] += 1
        rs = reject_reasons(pr, **thresholds)
        if not rs:
            out["kept"] += 1
        for r in rs:
            key = r.split(":", 1)[0]
            out[key] = out.get(key, 0) + 1
    return out
