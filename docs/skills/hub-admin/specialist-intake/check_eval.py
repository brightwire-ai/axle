#!/usr/bin/env python3
"""Static eval for the specialist-intake hub-admin skill."""

from __future__ import annotations

import pathlib
import sys

try:
    import yaml
except ImportError:
    sys.exit("check_eval.py needs PyYAML")

ROOT = pathlib.Path(__file__).resolve().parent
SKILL = (ROOT / "SKILL.md").read_text(encoding="utf-8")
FIXTURE = yaml.safe_load(
    (ROOT / "fixtures" / "specialist-intake.eval.yaml").read_text(encoding="utf-8")
)


def main() -> int:
    failed = 0
    for case in FIXTURE.get("cases") or []:
        expect = case.get("expect") or {}
        for marker in expect.get("skillMarkers") or []:
            if marker not in SKILL:
                print(f"{case['id']}: missing skill marker {marker!r}")
                failed += 1
        for marker in expect.get("forbidden") or []:
            if marker in SKILL:
                print(f"{case['id']}: forbidden skill marker {marker!r}")
                failed += 1
    if failed:
        print(f"{failed} eval check(s) failed")
        return 1
    print(f"{len(FIXTURE.get('cases') or [])} eval cases passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
