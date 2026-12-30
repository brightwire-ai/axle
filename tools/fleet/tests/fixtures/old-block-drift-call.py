#!/usr/bin/env python3
"""Pinned pre-#246 block-drift desired-render call pattern.

Older vendored block-drift.py seeds only hub/values.yaml and
bootstrap/values/hub-boards.yaml into an empty scratch directory, then runs
new-fleet.py without --new-spokes. This fixture records that invocation so
the compatibility test stays hermetic in a shallow checkout and after merge.
"""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", "..", "..", ".."))
OLD_SEED = ("hub/values.yaml", "bootstrap/values/hub-boards.yaml")


def seed_old_preserved_values(fleet: str, dest: str) -> None:
    for rel in OLD_SEED:
        src = os.path.join(fleet, rel)
        if not os.path.isfile(src):
            continue
        target = os.path.join(dest, rel)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        shutil.copyfile(src, target)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    ap.add_argument("fleet")
    ap.add_argument("dest")
    ap.add_argument("--inputs", required=True)
    ap.add_argument("--answers", required=True)
    ap.add_argument("--pins", required=True)
    ap.add_argument("--release", required=True)
    ap.add_argument("--generator", default=ROOT)
    a = ap.parse_args(argv)

    fleet = os.path.abspath(a.fleet)
    dest = os.path.abspath(a.dest)
    os.makedirs(dest, exist_ok=True)
    seed_old_preserved_values(fleet, dest)
    script = os.path.join(a.generator, "tools", "fleet", "new-fleet.py")
    template = os.path.join(a.generator, "fleet-template")
    proc = subprocess.run(
        [
            sys.executable,
            script,
            dest,
            "--inputs",
            a.inputs,
            "--answers",
            a.answers,
            "--pins",
            a.pins,
            "--release",
            a.release,
            "--template",
            template,
        ],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        sys.stderr.write(proc.stderr or proc.stdout)
        return proc.returncode
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
