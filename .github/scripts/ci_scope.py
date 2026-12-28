#!/usr/bin/env python3
"""Determine CI job scope for .github/workflows/ci.yml.

Emits `docs_only=true` to GITHUB_OUTPUT only when the diff for a pull_request
or merge_group event is non-empty and every changed file is documentation that
cannot affect chart, service, database, or cluster tests. Every error, unknown
event, missing SHA, or non-doc path fails safe to `docs_only=false`.
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path

ZERO_SHA = "0" * 40
# docs/templates/** contains fixtures read by charts/axle-spoke/tests/*.
EXCLUDED_DOC_PREFIXES = ("docs/templates/",)


def is_docs_only(paths: list[str]) -> bool:
    """Return True iff paths is non-empty and every path is safe docs-only."""
    cleaned = [p.strip() for p in paths if p.strip()]
    if not cleaned:
        return False
    for path in cleaned:
        if not path.startswith("docs/"):
            return False
        if any(path.startswith(prefix) for prefix in EXCLUDED_DOC_PREFIXES):
            return False
    return True


def _changed_files(repo: Path, base: str, head: str) -> list[str] | None:
    if not base or not head or base == ZERO_SHA or head == ZERO_SHA:
        return None
    proc = subprocess.run(
        ["git", "diff", "--name-only", f"{base}...{head}"],
        cwd=repo,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        return None
    return [line.strip() for line in proc.stdout.splitlines() if line.strip()]


def _write_output(output_path: str | None, docs_only: bool) -> None:
    line = f"docs_only={'true' if docs_only else 'false'}\n"
    if output_path:
        with open(output_path, "a", encoding="utf-8") as fh:
            fh.write(line)
    else:
        sys.stdout.write(line)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Compute CI docs_only scope.")
    parser.add_argument("--event", required=True)
    parser.add_argument("--base", default="")
    parser.add_argument("--head", default="")
    parser.add_argument("--repo", default=".")
    parser.add_argument("--github-output", default=os.environ.get("GITHUB_OUTPUT", ""))
    args = parser.parse_args(argv)

    docs_only = False
    if args.event in ("pull_request", "merge_group"):
        changed = _changed_files(Path(args.repo), args.base, args.head)
        if changed is not None:
            docs_only = is_docs_only(changed)

    print(
        f"ci_scope: event={args.event} docs_only={'true' if docs_only else 'false'}",
        file=sys.stderr,
    )
    _write_output(args.github_output or None, docs_only)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
