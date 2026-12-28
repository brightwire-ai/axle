"""Import the legacy Pulse `modeleval` banks as `orch-task.v1` rows (card ME04).

Sources (archive branch `archive/modeleval-2026-09` of the legacy gepa-pilot repository):

* `tracks/data/orchestrator_v2/{L0,L1,L2}_{plan,review}.jsonl` and `CONTROL_human.jsonl`: 47 plan and
  review rows plus 12 controls. Imported as `split: smoke`. The controls are `author_class:
  frontier_proxy` (BANK_MANIFEST.json: authored by claude-opus-5-max under option B, 2026-08-12; not
  human), every other row `author_class: model`.
* `tracks/data/agentic_coding_l3.jsonl`: 10 Planka context-trap items. Imported as `mode: tools`,
  `tier: L3`, `split: gate` with the legacy validation block kept verbatim under `expect`.

Every string is redacted (tenant hostnames, namespaces, channel ids, keys) and the importer refuses
to write a row that still matches a redaction rule.

    python -m modeleval.legacy_import --src ~/.openclaw/workspace/gepa-pilot/modeleval --out tools/modeleval/fixtures/legacy
"""

from __future__ import annotations

import argparse
import sys
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from .redact import redact, residual_problems
from .schemas import iter_jsonl, write_jsonl
from .tasks import validate_rows

ORCH_FILES = (
    "L0_plan.jsonl",
    "L0_review.jsonl",
    "L1_plan.jsonl",
    "L1_review.jsonl",
    "L2_plan.jsonl",
    "L2_review.jsonl",
    "CONTROL_human.jsonl",
)
L3_FILE = "agentic_coding_l3.jsonl"

# The legacy review gold used accept | kickback; the Axle REVIEW shape is approve | changes <tag>.
# Legacy defects map to the closest board-conventions tag; unknown defects become missing-evidence,
# the most common legacy kickback cause.
_DEFECT_TAG = {
    "missing_verify": "missing-evidence",
    "false_green": "verify-fail",
    "failing_tests": "verify-fail",
    "scope": "scope-creep",
    "scope_creep": "scope-creep",
    "matrix_apply_scope_breach": "scope-creep",
    "unapproved_extra_spoke_reset": "constraint-breach",
    "wrong_sm_key_name": "verify-fail",
    "fake_sso_qa": "verify-fail",
    "secret": "unsafe",
    "secrets": "unsafe",
}


def _tag_for(defect_ids: list[str]) -> str:
    for d in defect_ids:
        for key, tag in _DEFECT_TAG.items():
            if key in d:
                return tag
    return "missing-evidence"


def convert_orch_row(row: dict[str, Any], filename: str) -> dict[str, Any]:
    is_control = bool(row.get("control")) or filename.startswith("CONTROL")
    out: dict[str, Any] = {
        "schema": "orch-task.v1",
        "id": f"legacy-{row['id']}".replace("_", "-").lower(),
        "mode": row["mode"],
        "tier": row["tier"],
        "type": row.get("type", ""),
        "input": {
            "prompt": row["prompt"],
            **({"context": row["context"]} if row.get("context") else {}),
        },
        "expect": dict(row.get("expect") or {}),
        "source": f"legacy:orchestrator_v2/{filename}",
        "week": None,
        "split": "smoke",
        "author_class": "frontier_proxy" if is_control else "model",
        "author": str(row.get("author", "")),
    }
    if row.get("difficulty_notes"):
        out["notes"] = str(row["difficulty_notes"])
    if row["mode"] == "review":
        expect = row.get("expect") or {}
        defect_ids = list(row.get("defect_ids") or [])
        accept = expect.get("accept") in (True, "accept", 1)
        gold: dict[str, Any] = {"verdict": "approve" if accept else "changes"}
        if not accept:
            gold["tag"] = _tag_for(defect_ids)
        if defect_ids:
            gold["defect_ids"] = defect_ids
        if isinstance(expect.get("defect_aliases"), dict):
            gold["defect_aliases"] = {
                k: list(v) for k, v in expect["defect_aliases"].items()
            }
        out["gold"] = gold
    return out


def convert_l3_row(row: dict[str, Any]) -> dict[str, Any]:
    expect = dict(row.get("validation") or {})
    expect["expected_tools"] = list(row.get("expected_tools") or [])
    if row.get("expected_tools_any_of"):
        expect["expected_tools_any_of"] = row["expected_tools_any_of"]
    out: dict[str, Any] = {
        "schema": "orch-task.v1",
        "id": f"legacy-{row['id']}".replace("_", "-").lower(),
        "mode": "tools",
        "tier": "L3",
        "type": str(row.get("category", "context_trap")),
        "input": {"prompt": row["brief"]},
        "expect": expect,
        "source": f"legacy:{L3_FILE}",
        "week": None,
        "split": "gate",
        "author_class": "model",
        "author": "legacy-agentic-coding-l3",
    }
    if row.get("why_l3"):
        out["notes"] = str(row["why_l3"])
    return out


def import_legacy(src: Path) -> dict[str, list[dict[str, Any]]]:
    """Return {relative output file: rows}. Raises if a row fails redaction or the schema."""
    out: dict[str, list[dict[str, Any]]] = {}
    data = src / "tracks" / "data"
    for name in ORCH_FILES:
        p = data / "orchestrator_v2" / name
        if not p.exists():
            continue
        rows = [redact(convert_orch_row(r, name)) for r in iter_jsonl(p)]
        out[f"orchestration/{name}"] = validate_rows(rows, "orch-task.v1")
    p = data / L3_FILE
    if p.exists():
        rows = [redact(convert_l3_row(r)) for r in iter_jsonl(p)]
        out["tools/l3_context_traps.jsonl"] = validate_rows(rows, "orch-task.v1")
    problems: list[str] = []
    for fname, rows in out.items():
        for r in rows:
            problems += [f"{fname}:{r['id']}{p}" for p in residual_problems(r)]
    if problems:
        raise ValueError(
            "redaction left residual identifiers: " + "; ".join(problems[:10])
        )
    return out


def write_import(src: Path, dest: Path) -> dict[str, int]:
    counts: dict[str, int] = {}
    for fname, rows in import_legacy(src).items():
        counts[fname] = write_jsonl(dest / fname, rows)
    return counts


def main(argv: Iterable[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument(
        "--src", required=True, type=Path, help="legacy modeleval directory"
    )
    ap.add_argument(
        "--out", required=True, type=Path, help="fixtures/legacy output directory"
    )
    args = ap.parse_args(list(argv) if argv is not None else None)
    counts = write_import(args.src, args.out)
    for fname, n in sorted(counts.items()):
        print(f"{n:4d}  {fname}")
    print(f"{sum(counts.values()):4d}  total rows (all split smoke or gate)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
