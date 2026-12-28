#!/usr/bin/env python3
"""Merge JSONL worker outputs into one JSON array (T2/T3 map join plumbing).

Each line: JSON object. Blank lines skipped. Bad lines counted.
Adds _worker_line and optional --worker-id field.

  python3 merge_jsonl.py --in a.jsonl b.jsonl --out merged.json
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any


def merge_jsonl(
    paths: list[Path], worker_ids: list[str] | None = None
) -> dict[str, Any]:
    items: list[dict] = []
    stats = {"files": len(paths), "lines": 0, "ok": 0, "bad": 0}
    for i, path in enumerate(paths):
        wid = worker_ids[i] if worker_ids and i < len(worker_ids) else path.stem
        text = path.read_text(encoding="utf-8", errors="replace")
        for ln, line in enumerate(text.splitlines(), 1):
            line = line.strip()
            if not line:
                continue
            stats["lines"] += 1
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                stats["bad"] += 1
                continue
            if not isinstance(obj, dict):
                stats["bad"] += 1
                continue
            obj = dict(obj)
            obj.setdefault("_worker", wid)
            obj["_worker_line"] = ln
            items.append(obj)
            stats["ok"] += 1
    return {"items": items, "stats": stats}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--in", dest="inputs", nargs="+", required=True)
    ap.add_argument("--out")
    ap.add_argument("--worker-id", dest="worker_ids", nargs="*")
    args = ap.parse_args(argv)
    result = merge_jsonl([Path(p) for p in args.inputs], args.worker_ids)
    text = json.dumps(result, indent=2) + "\n"
    if args.out:
        Path(args.out).write_text(text)
    else:
        sys.stdout.write(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
