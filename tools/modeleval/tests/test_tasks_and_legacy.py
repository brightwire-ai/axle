"""Task-set loading, the split rule as code, and the imported legacy fixtures (ME04 acceptance 1)."""

from __future__ import annotations

import re
from pathlib import Path

import pytest
from modeleval.redact import residual_problems
from modeleval.schemas import SchemaError, iter_jsonl
from modeleval.tasks import (
    TaskSetError,
    load_tasks,
    select_split,
    task_set_id,
    validate_rows,
)

# The repository layering law (ci.yml): no tenant namespaces, tenant hostnames or the legacy project id
# in core paths. Assembled here so this test file passes the same check.
_DOMAIN = ".".join(("brightwire", "ai"))
LAYERING = re.compile(
    r"client-[a-z][a-z0-9-]*|[a-z]+-[a-z]+-[0-9]{6}-[a-z0-9]{2}|[a-z0-9-]+\."
    + re.escape(_DOMAIN)
)


def _legacy_files(fixtures_dir: Path) -> list[Path]:
    files = sorted((fixtures_dir / "legacy").rglob("*.jsonl"))
    assert files, "legacy fixtures missing; run python -m modeleval.legacy_import"
    return files


def test_legacy_fixtures_validate_and_count(fixtures_dir):
    rows = load_tasks(_legacy_files(fixtures_dir), "orch-task.v1")
    by_mode = {}
    for r in rows:
        by_mode[r["mode"]] = by_mode.get(r["mode"], 0) + 1
    assert by_mode["tools"] == 10
    assert by_mode["plan"] + by_mode["review"] == 59  # 47 bank rows + 12 controls
    assert sum(1 for r in rows if r["author_class"] == "frontier_proxy") == 12


def test_every_legacy_row_is_smoke_or_gate(fixtures_dir):
    for r in load_tasks(_legacy_files(fixtures_dir), "orch-task.v1"):
        assert r["source"].startswith("legacy:")
        assert r["split"] in ("smoke", "gate"), r["id"]
        assert (r["split"] == "gate") == (r["mode"] == "tools"), r["id"]


def test_legacy_rows_carry_no_tenant_identifiers_or_residuals(fixtures_dir):
    for f in _legacy_files(fixtures_dir):
        text = f.read_text(encoding="utf-8")
        assert not LAYERING.search(text), (
            f"{f.name}: tenant identifier survived redaction"
        )
        for row in iter_jsonl(f):
            assert residual_problems(row) == [], row["id"]


def test_review_rows_have_gold_verdict_and_tag(fixtures_dir):
    rows = [
        r
        for r in load_tasks(_legacy_files(fixtures_dir), "orch-task.v1")
        if r["mode"] == "review"
    ]
    assert rows
    for r in rows:
        assert r["gold"]["verdict"] in ("approve", "changes")
        if r["gold"]["verdict"] == "changes":
            assert r["gold"]["tag"]
            assert r["gold"]["defect_ids"]


def test_tools_rows_keep_legacy_validation_block(fixtures_dir):
    rows = [
        r
        for r in load_tasks(_legacy_files(fixtures_dir), "orch-task.v1")
        if r["mode"] == "tools"
    ]
    assert all(r["tier"] == "L3" for r in rows)
    assert all(
        "forbid_move_to" in r["expect"] or "forbid_move" in r["expect"] for r in rows
    )
    assert all(r["expect"].get("require_all_checks") is True for r in rows)


def test_decide_split_refuses_legacy_rows(fixtures_dir):
    rows = load_tasks(_legacy_files(fixtures_dir), "orch-task.v1")
    with pytest.raises(TaskSetError, match="decide split refused"):
        select_split(rows, "decide")


def test_decide_split_refuses_tune_rows_mixed_in():
    rows = [
        {"id": "a", "split": "decide", "source": "board:x"},
        {"id": "b", "split": "tune", "source": "board:x"},
    ]
    with pytest.raises(TaskSetError):
        select_split(rows, "decide")
    assert [r["id"] for r in select_split(rows, "tune")] == ["b"]


def test_schema_pins_legacy_source_to_smoke_or_gate():
    row = {
        "schema": "orch-task.v1",
        "id": "legacy-x",
        "mode": "plan",
        "tier": "L0",
        "input": {"prompt": "p"},
        "expect": {"no_code": True},
        "source": "legacy:orchestrator_v2/L0_plan.jsonl",
        "split": "decide",
        "author_class": "model",
    }
    with pytest.raises(SchemaError):
        validate_rows([row], "orch-task.v1")
    row["split"] = "smoke"
    assert validate_rows([row], "orch-task.v1")


def test_duplicate_ids_rejected():
    row = {
        "schema": "orch-task.v1",
        "id": "dup",
        "mode": "plan",
        "tier": "L0",
        "input": {"prompt": "p"},
        "expect": {"a": 1},
        "source": "board:b",
        "split": "decide",
        "author_class": "human",
    }
    with pytest.raises(SchemaError, match="duplicate id"):
        validate_rows([row, dict(row)], "orch-task.v1")


def test_task_set_id_is_content_addressed(fixtures_dir):
    rows = load_tasks(_legacy_files(fixtures_dir), "orch-task.v1")
    a = task_set_id(rows, "legacy")
    b = task_set_id(list(reversed(rows)), "legacy")
    assert a == b and a.startswith("legacy@") and len(a) == len("legacy@") + 12
    rows[0] = dict(rows[0], notes="changed")
    assert task_set_id(rows, "legacy") != a


def test_code_task_schema_roundtrip():
    row = {
        "schema": "code-task.v1",
        "id": "ct-axle-233",
        "repo": "org/axle",
        "pr_number": 233,
        "base_sha": "a" * 40,
        "solution_sha": "b" * 40,
        "brief": {
            "goal": "Stream state backups into a resumable upload instead of staging the archive in tmp.",
            "source": "pr_body",
        },
        "owns": ["services/sidecar/**"],
        "hidden_tests": ["services/sidecar/test/backup.test.js"],
        "test_runner": "node-test",
        "test_command": ["npm", "test", "--silent"],
        "cwd": "services/sidecar",
        "difficulty": "l2",
        "difficulty_source": "dry_run",
        "lane": "premium",
        "merged_at": "2026-09-22T18:10:00Z",
        "week": "2026-W39",
        "split": "decide",
        "budget_usd": 1.5,
        "timeout_seconds": 1800,
    }
    assert validate_rows([row], "code-task.v1")
    bad = dict(row, base_sha=row["solution_sha"][:39])
    with pytest.raises(SchemaError):
        validate_rows([bad], "code-task.v1")
