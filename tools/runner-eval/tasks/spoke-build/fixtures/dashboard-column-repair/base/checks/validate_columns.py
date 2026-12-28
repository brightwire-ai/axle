"""Deterministic column-binding checker for JSONL-backed pulse.dashboard.v2 fixtures."""

from __future__ import annotations

import json
from pathlib import Path


def load_jsonl_dataset_columns(datasets_dir: Path) -> dict[str, set[str]]:
    catalog: dict[str, set[str]] = {}
    for schema_path in sorted(datasets_dir.glob("*.schema.json")):
        meta = json.loads(schema_path.read_text(encoding="utf-8"))
        ref = meta["ref"]
        declared = {col["name"] for col in meta.get("columns") or []}
        jsonl_path = datasets_dir / meta["file"]
        if jsonl_path.is_file():
            observed: set[str] = set()
            for line in jsonl_path.read_text(encoding="utf-8").splitlines():
                stripped = line.strip()
                if stripped:
                    observed.update(json.loads(stripped).keys())
            declared = declared & observed
        catalog[ref] = declared
    return catalog


def check_dashboard_columns(doc: dict, datasets_dir: Path) -> list[str]:
    errors: list[str] = []
    if doc.get("schema") != "pulse.dashboard.v2":
        errors.append("schema must be 'pulse.dashboard.v2'")
    if doc.get("visibility") != "shared":
        errors.append("visibility must be 'shared'")

    catalog = load_jsonl_dataset_columns(datasets_dir)
    for block in doc.get("blocks") or []:
        btype = block.get("type")
        bid = block.get("id") or "<unnamed>"
        if btype == "embed":
            errors.append(f"block '{bid}': embed blocks are disallowed")
        sources: list[tuple[str, dict]] = []
        if btype == "kpis":
            for tile in block.get("tiles") or []:
                if isinstance(tile.get("dataSource"), dict):
                    sources.append((f"kpi:{tile.get('id')}", tile["dataSource"]))
        elif isinstance(block.get("dataSource"), dict):
            sources.append((f"{btype}:{bid}", block["dataSource"]))

        for ctx, ds in sources:
            ref = ds.get("ref")
            if ref not in catalog:
                errors.append(f"{ctx}: unknown dataset '{ref}'")
                continue
            valid = catalog[ref]
            q = ds.get("query") or {}
            projected: set[str] = set()
            for sel in q.get("select") or []:
                col = sel.get("col")
                if col != "*" and col not in valid:
                    errors.append(f"{ctx}: unknown select column '{col}'")
                projected.add(sel.get("as") or col)
            for wh in q.get("where") or []:
                col = wh.get("col")
                if col not in valid:
                    errors.append(f"{ctx}: unknown where column '{col}'")
            for gb in q.get("groupBy") or []:
                if gb not in valid:
                    errors.append(f"{ctx}: unknown groupBy column '{gb}'")
            for ob in q.get("orderBy") or []:
                col = ob.get("col")
                if col not in valid and col not in projected:
                    errors.append(f"{ctx}: unknown orderBy column '{col}'")
            if btype == "chart":
                chart = block.get("chart") or {}
                for axis in ("x", "y", "series", "category", "value"):
                    col = chart.get(axis)
                    if col and col not in projected:
                        errors.append(
                            f"{ctx}: chart axis '{axis}' column '{col}' missing"
                        )
            if btype == "table":
                for tcol in block.get("columns") or []:
                    field = tcol.get("field")
                    if field and field not in projected:
                        errors.append(f"{ctx}: table field '{field}' missing")
    return errors
