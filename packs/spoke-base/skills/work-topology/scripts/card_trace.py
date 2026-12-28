#!/usr/bin/env python3
"""Append / validate card-shaped execution traces (WT-OBS).

Trace schema (JSONL line or ## CARD_TRACE block fields):
  card_id, task_name, topology, role, model, lane, context_profile,
  tokens_in, tokens_out, latency_ms, cost_usd, edge_out_hash,
  verifier_verdict (pass|kill|skip|n/a), ts

  python3 card_trace.py --append traces.jsonl --record '{...}'
  python3 card_trace.py --validate traces.jsonl
  python3 card_trace.py --hash-edge --file edge.json
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
from pathlib import Path
from typing import Any

REQUIRED = ["task_name", "topology", "role"]
OPTIONAL = [
    "card_id",
    "model",
    "lane",
    "context_profile",
    "tokens_in",
    "tokens_out",
    "latency_ms",
    "cost_usd",
    "edge_out_hash",
    "verifier_verdict",
    "ts",
]


def edge_hash(obj: Any) -> str:
    blob = json.dumps(obj, sort_keys=True, default=str).encode()
    return hashlib.sha256(blob).hexdigest()[:16]


def validate_record(r: dict[str, Any]) -> list[str]:
    errs = []
    for k in REQUIRED:
        if not r.get(k):
            errs.append(f"missing:{k}")
    vv = r.get("verifier_verdict")
    if vv is not None and vv not in ("pass", "kill", "skip", "n/a", None, ""):
        errs.append(f"bad_verdict:{vv}")
    return errs


def append_record(path: Path, record: dict[str, Any]) -> dict[str, Any]:
    r = dict(record)
    r.setdefault("ts", time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
    errs = validate_record(r)
    if errs:
        raise SystemExit(f"invalid record: {errs}")
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a") as f:
        f.write(json.dumps(r, sort_keys=True) + "\n")
    return r


def validate_file(path: Path) -> dict[str, Any]:
    lines = path.read_text().splitlines() if path.exists() else []
    ok = bad = 0
    kills = passes = 0
    errors = []
    for i, line in enumerate(lines, 1):
        line = line.strip()
        if not line:
            continue
        try:
            r = json.loads(line)
        except json.JSONDecodeError as e:
            bad += 1
            errors.append(f"line{i}:json:{e}")
            continue
        errs = validate_record(r)
        if errs:
            bad += 1
            errors.append(f"line{i}:{errs}")
        else:
            ok += 1
            if r.get("verifier_verdict") == "kill":
                kills += 1
            elif r.get("verifier_verdict") == "pass":
                passes += 1
    decisions = kills + passes
    return {
        "ok_lines": ok,
        "bad_lines": bad,
        "kills": kills,
        "passes": passes,
        "kill_rate": (kills / decisions) if decisions else None,
        "errors": errors[:20],
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--append")
    ap.add_argument("--record", help="JSON object")
    ap.add_argument("--validate")
    ap.add_argument("--hash-edge", action="store_true")
    ap.add_argument("--file")
    args = ap.parse_args(argv)

    if args.hash_edge:
        obj = (
            json.loads(Path(args.file).read_text())
            if args.file
            else json.load(sys.stdin)
        )
        print(edge_hash(obj))
        return 0

    if args.append and args.record:
        r = append_record(Path(args.append), json.loads(args.record))
        print(json.dumps({"appended": r}, indent=2))
        return 0

    if args.validate:
        print(json.dumps(validate_file(Path(args.validate)), indent=2))
        return 0

    ap.error("need --append/--record, --validate, or --hash-edge")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
