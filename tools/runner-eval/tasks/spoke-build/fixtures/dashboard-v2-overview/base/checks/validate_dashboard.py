"""Deterministic pulse.dashboard.v2 structural and column-binding checker."""

from __future__ import annotations

import csv
import json
from pathlib import Path

REQUIRED_TOP_LEVEL = ("schema", "id", "section", "title", "visibility", "blocks")
ALLOWED_VISIBILITY = {"shared", "private", "public"}


def load_dataset_columns(datasets_dir: Path) -> dict[str, set[str]]:
    catalog: dict[str, set[str]] = {}
    for schema_path in sorted(datasets_dir.glob("*.schema.json")):
        meta = json.loads(schema_path.read_text(encoding="utf-8"))
        ref = meta["ref"]
        declared = {col["name"] for col in meta.get("columns") or []}
        csv_path = datasets_dir / meta["file"]
        if csv_path.is_file():
            with csv_path.open(encoding="utf-8") as fh:
                reader = csv.reader(fh)
                header = next(reader, [])
            declared = declared & set(header)
        catalog[ref] = declared
    return catalog


def _iter_blocks(blocks: list[dict]):
    for block in blocks:
        yield block
        if isinstance(block.get("blocks"), list):
            yield from _iter_blocks(block["blocks"])


def _check_data_source(
    ds: dict, catalog: dict[str, set[str]], context: str
) -> tuple[list[str], set[str]]:
    errors: list[str] = []
    ref = ds.get("ref")
    if ref not in catalog:
        return [f"{context}: unknown dataset ref '{ref}'"], set()
    valid_cols = catalog[ref]
    query = ds.get("query") or {}
    projected: set[str] = set()
    for item in query.get("select") or []:
        col = item.get("col")
        if col != "*" and col not in valid_cols:
            errors.append(f"{context}: select column '{col}' missing in '{ref}'")
        projected.add(item.get("as") or col)
    for clause in query.get("where") or []:
        col = clause.get("col")
        if col not in valid_cols:
            errors.append(f"{context}: where column '{col}' missing in '{ref}'")
    for col in query.get("groupBy") or []:
        if col not in valid_cols:
            errors.append(f"{context}: groupBy column '{col}' missing in '{ref}'")
    for item in query.get("orderBy") or []:
        col = item.get("col")
        if col not in valid_cols and col not in projected:
            errors.append(f"{context}: orderBy column '{col}' missing in '{ref}'")
    return errors, projected


def validate_dashboard(doc: dict, datasets_dir: Path) -> list[str]:
    errors: list[str] = []
    for key in REQUIRED_TOP_LEVEL:
        if key not in doc or doc[key] in (None, "", []):
            errors.append(f"missing required top-level key '{key}'")
    if doc.get("schema") != "pulse.dashboard.v2":
        errors.append("schema must be 'pulse.dashboard.v2'")
    if doc.get("visibility") not in ALLOWED_VISIBILITY:
        errors.append("visibility must be shared, private, or public")

    catalog = load_dataset_columns(datasets_dir)
    blocks = doc.get("blocks") or []
    for block in _iter_blocks(blocks):
        btype = block.get("type")
        bid = block.get("id") or "<unnamed>"
        if btype == "embed":
            errors.append(f"block '{bid}': embed blocks are disallowed")
        if btype == "kpis":
            for tile in block.get("tiles") or []:
                ds = tile.get("dataSource")
                if isinstance(ds, dict):
                    ds_errs, projected = _check_data_source(
                        ds, catalog, f"kpi:{tile.get('id')}"
                    )
                    errors.extend(ds_errs)
                    field = tile.get("field")
                    if field and projected and field not in projected:
                        errors.append(
                            f"kpi:{tile.get('id')}: field '{field}' not in query select"
                        )
        elif btype == "chart":
            ds_errs, projected = _check_data_source(
                block.get("dataSource") or {}, catalog, f"chart:{bid}"
            )
            errors.extend(ds_errs)
            chart = block.get("chart") or {}
            for axis in ("x", "y", "series", "category", "value"):
                col = chart.get(axis)
                if col and projected and col not in projected:
                    errors.append(
                        f"chart:{bid}: axis '{axis}' column '{col}' not in query select"
                    )
        elif btype == "table":
            ds_errs, projected = _check_data_source(
                block.get("dataSource") or {}, catalog, f"table:{bid}"
            )
            errors.extend(ds_errs)
            for col in block.get("columns") or []:
                field = col.get("field")
                if field and projected and field not in projected:
                    errors.append(
                        f"table:{bid}: column field '{field}' not in query select"
                    )
    return errors
