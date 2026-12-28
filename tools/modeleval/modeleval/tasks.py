"""Task sets (`orch-task.v1`, `code-task.v1`): loading, validation and the split rules.

The contamination rule as code (PRD 6.1.7, plan Section 1): a run on `--split decide` refuses to
include `tune`, `smoke` or `gate` rows; legacy rows are always `smoke` or `gate` (the schema pins
that for `source: legacy:*`, `select_split` re-checks it), so they can never decide an alias change.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Iterable, Sequence
from pathlib import Path
from typing import Any

from .schemas import SchemaError, iter_jsonl, schema_problems

SPLITS = ("decide", "tune", "smoke", "gate")
TASK_SCHEMAS = {"orch-task.v1", "code-task.v1"}


class TaskSetError(ValueError):
    pass


def validate_rows(rows: Iterable[dict[str, Any]], schema: str) -> list[dict[str, Any]]:
    if schema not in TASK_SCHEMAS:
        raise TaskSetError(f"unknown task schema {schema!r}")
    out: list[dict[str, Any]] = []
    problems: list[str] = []
    seen: set[str] = set()
    for i, row in enumerate(rows):
        for p in schema_problems(schema, row):
            problems.append(f"row {i} ({row.get('id', '?')}): {p}")
        rid = row.get("id")
        if rid in seen:
            problems.append(f"row {i}: duplicate id {rid!r}")
        seen.add(rid)
        out.append(row)
    if problems:
        raise SchemaError(schema, problems)
    return out


def load_tasks(paths: Sequence[str | Path], schema: str) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for p in paths:
        rows.extend(iter_jsonl(p))
    return validate_rows(rows, schema)


def select_split(rows: Iterable[dict[str, Any]], split: str) -> list[dict[str, Any]]:
    """Rows of one split. On `decide`, any smoke/tune/gate row or legacy row is an error, not a skip:
    a caller who mixed them in has a contaminated set and must not get a quiet subset back."""
    if split not in SPLITS:
        raise TaskSetError(f"split must be one of {SPLITS}, got {split!r}")
    rows = list(rows)
    if split == "decide":
        bad = [
            r
            for r in rows
            if r.get("split") != "decide"
            or str(r.get("source", "")).startswith("legacy:")
        ]
        if bad:
            ids = ", ".join(str(r.get("id")) for r in bad[:5])
            raise TaskSetError(
                f"decide split refused: {len(bad)} row(s) are not decide rows or come from legacy ({ids}{', ...' if len(bad) > 5 else ''})"
            )
        return rows
    return [r for r in rows if r.get("split") == split]


def task_set_id(rows: Sequence[dict[str, Any]], name: str) -> str:
    """`<name>@<sha256 prefix>` over sorted row ids and their canonical JSON; the packet's task_set_id."""
    h = hashlib.sha256()
    for row in sorted(rows, key=lambda r: str(r.get("id"))):
        h.update(json.dumps(row, sort_keys=True, ensure_ascii=False).encode("utf-8"))
        h.update(b"\n")
    return f"{name}@{h.hexdigest()[:12]}"


__all__ = [
    "SPLITS",
    "TaskSetError",
    "validate_rows",
    "load_tasks",
    "select_split",
    "task_set_id",
]
