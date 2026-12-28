#!/usr/bin/env python3
"""Deterministic T3 reducer: normalize / dedupe / filter finding records.

Input: JSON array or {\"findings\": [...]} of objects with optional keys:
  id, claim, evidence, source, url, confidence, tags, status

Output: {
  \"findings\": [...reduced...],
  \"stats\": {raw, kept, dropped_dupes, dropped_malformed, dropped_low_confidence},
  \"by_source\": {...}
}

CLI:
  python3 reduce_findings.py --in path.json --out path.json
  python3 reduce_findings.py --in path.json --min-confidence 0.5
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from collections import Counter
from pathlib import Path
from typing import Any


def _norm_str(v: Any) -> str:
    if v is None:
        return ""
    s = str(v).strip().lower()
    s = re.sub(r"\s+", " ", s)
    return s


def _fingerprint(item: dict) -> str:
    claim = _norm_str(item.get("claim") or item.get("title") or item.get("name") or "")
    src = _norm_str(item.get("source") or item.get("url") or "")
    if not claim and not src:
        # stable hash of sorted items
        blob = json.dumps(item, sort_keys=True, default=str)
        return hashlib.sha256(blob.encode()).hexdigest()[:16]
    return hashlib.sha256(f"{claim}|{src}".encode()).hexdigest()[:16]


def _is_malformed(item: Any) -> bool:
    if not isinstance(item, dict):
        return True
    claim = (
        item.get("claim") or item.get("title") or item.get("name") or item.get("text")
    )
    if claim is None or str(claim).strip() == "":
        return True
    return False


def reduce_findings(
    raw: list[Any],
    *,
    min_confidence: float | None = None,
    drop_status: set[str] | None = None,
) -> dict[str, Any]:
    drop_status = drop_status or {"invalid", "malformed", "duplicate"}
    stats = Counter()
    stats["raw"] = len(raw)
    seen: set[str] = set()
    kept: list[dict] = []
    by_source: Counter = Counter()

    for item in raw:
        if _is_malformed(item):
            stats["dropped_malformed"] += 1
            continue
        assert isinstance(item, dict)
        status = _norm_str(item.get("status"))
        if status in drop_status:
            stats["dropped_status"] += 1
            continue
        conf = item.get("confidence")
        if min_confidence is not None and conf is not None:
            try:
                if float(conf) < min_confidence:
                    stats["dropped_low_confidence"] += 1
                    continue
            except (TypeError, ValueError):
                stats["dropped_malformed"] += 1
                continue
        fp = _fingerprint(item)
        if fp in seen:
            stats["dropped_dupes"] += 1
            continue
        seen.add(fp)
        out = dict(item)
        out["_fp"] = fp
        kept.append(out)
        src = out.get("source") or out.get("url") or "unknown"
        by_source[str(src)] += 1
        stats["kept"] += 1

    # stable sort: confidence desc then claim
    def sort_key(x: dict) -> tuple:
        try:
            c = float(x.get("confidence") or 0)
        except (TypeError, ValueError):
            c = 0.0
        claim = str(x.get("claim") or x.get("title") or x.get("name") or "")
        return (-c, claim.lower())

    kept.sort(key=sort_key)
    return {
        "findings": kept,
        "stats": dict(stats),
        "by_source": dict(by_source),
        "compression_ratio": (stats["kept"] / stats["raw"]) if stats["raw"] else 1.0,
    }


def _load(path: Path) -> list[Any]:
    data = json.loads(path.read_text())
    if isinstance(data, list):
        return data
    if isinstance(data, dict) and isinstance(data.get("findings"), list):
        return data["findings"]
    raise SystemExit(f"expected list or {{findings:[]}} in {path}")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--in", dest="inp", required=True)
    ap.add_argument("--out", dest="out")
    ap.add_argument("--min-confidence", type=float, default=None)
    args = ap.parse_args(argv)
    raw = _load(Path(args.inp))
    result = reduce_findings(raw, min_confidence=args.min_confidence)
    text = json.dumps(result, indent=2) + "\n"
    if args.out:
        Path(args.out).write_text(text)
    else:
        sys.stdout.write(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
