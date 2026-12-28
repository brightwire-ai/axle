#!/usr/bin/env python3
"""Parse / validate TOPOLOGY_SCORECARD blocks; compute kill-rate helpers.

python3 scorecard.py --validate --file epic.md
python3 scorecard.py --from-json score.json
python3 scorecard.py --aggregate a.md b.md
"""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from typing import Any

FIELD_RE = re.compile(r"^-\s*([a-z0-9_]+)\s*:\s*(.*)$", re.I | re.M)
BLOCK_RE = re.compile(
    r"##\s*TOPOLOGY_SCORECARD\s*\n(.*?)(?=\n##\s|\Z)",
    re.I | re.S,
)

REQUIRED = [
    "topology_or_recipe",
    "width_budget",
    "width_actual_peak_ip",
    "verifier_kills",
    "kickbacks",
    "human_interventions",
]


def parse_scorecard(text: str) -> dict[str, Any] | None:
    m = BLOCK_RE.search(text)
    if not m:
        return None
    body = m.group(1)
    data: dict[str, Any] = {}
    for fm in FIELD_RE.finditer(body):
        k, v = fm.group(1).lower(), fm.group(2).strip()
        data[k] = v
    return data


def validate(data: dict[str, Any]) -> list[str]:
    errs = []
    for k in REQUIRED:
        if k not in data or data[k] == "":
            errs.append(f"missing_field:{k}")
    # numeric-ish
    for k in (
        "width_budget",
        "width_actual_peak_ip",
        "verifier_kills",
        "kickbacks",
        "human_interventions",
    ):
        if k in data and data[k] not in ("", "n/a", "N/A"):
            try:
                float(str(data[k]).split()[0].replace("%", ""))
            except ValueError:
                errs.append(f"non_numeric:{k}={data[k]!r}")
    return errs


def kill_rate(kills: float, decisions: float) -> float | None:
    if decisions <= 0:
        return None
    return kills / decisions


def aggregate(cards: list[dict[str, Any]]) -> dict[str, Any]:
    kills = kickbacks = humans = decisions = 0.0
    missing = 0
    for c in cards:
        if c is None:
            missing += 1
            continue
        try:
            kills += float(str(c.get("verifier_kills", 0)).split()[0])
            kickbacks += float(str(c.get("kickbacks", 0)).split()[0])
            humans += float(str(c.get("human_interventions", 0)).split()[0])
            # decisions ~= kills + implicit passes; if pass count present use it
            if "verifier_decisions" in c:
                decisions += float(str(c["verifier_decisions"]).split()[0])
            else:
                decisions += float(str(c.get("verifier_kills", 0)).split()[0]) + float(
                    str(c.get("verifier_passes", 0) or 0).split()[0]
                )
        except ValueError:
            continue
    kr = kill_rate(kills, decisions) if decisions else None
    return {
        "boards_or_epics": len(cards),
        "missing_scorecard": missing,
        "sum_verifier_kills": kills,
        "sum_kickbacks": kickbacks,
        "sum_human_interventions": humans,
        "verifier_kill_rate": kr,
        "signal": (
            "theater_risk"
            if kr == 0
            else "worker_quality_risk"
            if (kr or 0) >= 0.8
            else "ok"
            if kr is not None
            else "unknown"
        ),
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--validate", action="store_true")
    ap.add_argument("--file")
    ap.add_argument("--from-json")
    ap.add_argument("--aggregate", nargs="+", help="markdown files with scorecards")
    args = ap.parse_args(argv)

    if args.from_json:
        data = json.loads(Path(args.from_json).read_text())
        errs = validate(data)
        print(json.dumps({"data": data, "errors": errs, "ok": not errs}, indent=2))
        return 0 if not errs else 2

    if args.aggregate:
        parsed = []
        for f in args.aggregate:
            text = Path(f).read_text()
            parsed.append(parse_scorecard(text))
        print(json.dumps(aggregate(parsed), indent=2))
        return 0

    if args.file:
        text = Path(args.file).read_text()
        data = parse_scorecard(text)
        if data is None:
            print(json.dumps({"ok": False, "errors": ["no_TOPOLOGY_SCORECARD_block"]}))
            return 2
        errs = validate(data) if args.validate else []
        print(json.dumps({"ok": not errs, "data": data, "errors": errs}, indent=2))
        return 0 if not errs else 2

    ap.error("need --file, --from-json, or --aggregate")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
