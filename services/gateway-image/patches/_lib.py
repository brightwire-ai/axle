"""Shared helpers for Axle build-time patches.

Every patch is a python3 script with the interface
    patch.py --dist <dist dir> --root <openclaw package root> --mode apply|check
It must exit non-zero when any anchor is missing or not unique, so that a
version bump cannot silently produce an unpatched image.
"""
from __future__ import annotations

import argparse
import glob
import os
import sys


def parse_args(description: str) -> argparse.Namespace:
    p = argparse.ArgumentParser(description=description)
    p.add_argument("--dist", required=True)
    p.add_argument("--root", default=None)
    p.add_argument("--mode", choices=["apply", "check"], default="apply")
    return p.parse_args()


def die(msg: str) -> None:
    print(f"ERROR: {msg}", file=sys.stderr)
    sys.exit(1)


def find_one(dist: str, pattern: str, must_contain: str | None = None) -> str:
    """Return exactly one file matching dist/<pattern> (both .js and .mjs are
    tried when the pattern ends with .js) optionally containing must_contain."""
    pats = [pattern]
    if pattern.endswith(".js"):
        pats.append(pattern[:-3] + ".mjs")
    hits = []
    for pat in pats:
        for f in sorted(glob.glob(os.path.join(dist, pat))):
            if must_contain is None or must_contain in open(f, encoding="utf-8", errors="replace").read():
                hits.append(f)
    if not hits:
        die(f"no file matching {pats} containing {must_contain!r} under {dist}")
    if len(hits) > 1:
        die(f"anchor file not unique for {pats}: {hits}")
    return hits[0]


def replace_once(path: str, old: str, new: str, marker: str, mode: str) -> None:
    src = open(path, encoding="utf-8").read()
    if marker in src:
        print(f"  already applied: {os.path.basename(path)}")
        return
    n = src.count(old)
    if n == 0:
        die(f"anchor not found in {os.path.basename(path)}: {old[:80]!r}")
    if n != 1:
        die(f"anchor not unique ({n}x) in {os.path.basename(path)}: {old[:80]!r}")
    if mode == "check":
        print(f"  anchor ok: {os.path.basename(path)}")
        return
    open(path, "w", encoding="utf-8").write(src.replace(old, new, 1))
    print(f"  patched: {os.path.basename(path)}")
