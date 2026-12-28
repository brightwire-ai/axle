#!/usr/bin/env python3
"""Run one patch script in check mode with recording _lib helpers.

  census_driver.py <patches dir> <patch name> <dist> <root> <out.json>

The patch scripts stop at their first missing anchor (`_lib.die` exits). This
driver registers a stand-in `_lib` before the script imports it. The stand-in
records every `find_one` (file anchor) and `replace_once` (text anchor) call
and lets the script continue past a miss, so one run counts all anchors the
script reaches. Mode is forced to "check", so the script should not write. The
driver does not trust that: it takes a content manifest (tree_manifest.py) of
<root> and <dist> before and after the run and reports, as "modified", how many
paths were added, removed or changed. Timestamps play no part in that count.
patch_anchor_report.py runs this driver on a temporary copy of the package, so
a script that does write cannot reach the original.

Limits, stated so the numbers are not over-read:
- A script's own inline checks are seen only when they fail (they call `die`).
- After a miss the script runs on a stand-in empty file, so later branches may
  differ from a real run; an exception ends the census and is reported.
- A text anchor counts as matched only when it is present exactly once, or the
  patch marker is already present (the same rule `replace_once` applies).
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import runpy
import sys
import tempfile
import types

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tree_manifest import manifest_changes, scan_errors, tree_manifest  # noqa: E402


def _scan_roots(dist: str, root: str) -> list[str]:
    """<root>, and <dist> too when it is not inside <root>."""
    root, dist = os.path.realpath(root), os.path.realpath(dist)
    if os.path.commonpath([root, dist]) == root:
        return [root]
    return [root, dist]


def _contains(path: str, text: str) -> bool:
    with open(path, encoding="utf-8", errors="replace") as fh:
        return text in fh.read()


def main() -> int:
    patches_dir, name, dist, root, out = sys.argv[1:6]
    with tempfile.TemporaryDirectory(prefix="axle-census-") as tmp:
        result = census(patches_dir, name, dist, root, tmp)
    with open(out, "w", encoding="utf-8") as fh:
        json.dump(result, fh)
    return 0


def census(patches_dir: str, name: str, dist: str, root: str, tmp: str) -> dict:
    events: list[dict] = []
    empty = os.path.join(tmp, "missing-anchor-file.mjs")
    with open(empty, "w", encoding="utf-8"):
        pass

    def parse_args(description: str) -> argparse.Namespace:
        return argparse.Namespace(dist=dist, root=root, mode="check")

    def die(msg: str) -> None:
        events.append({"kind": "die", "ok": False, "detail": str(msg)[:200]})

    def find_one(dist_dir: str, pattern: str, must_contain: str | None = None) -> str:
        pats = [pattern]
        if pattern.endswith(".js"):
            pats.append(pattern[:-3] + ".mjs")
        hits = []
        for pat in pats:
            for f in sorted(glob.glob(os.path.join(dist_dir, pat))):
                if must_contain is None or _contains(f, must_contain):
                    hits.append(f)
        events.append(
            {
                "kind": "file",
                "ok": len(hits) == 1,
                "hits": len(hits),
                "pattern": pattern,
                "must_contain": (must_contain or "")[:120],
            }
        )
        return hits[0] if hits else empty

    def replace_once(path: str, old: str, new: str, marker: str, mode: str) -> None:
        with open(path, encoding="utf-8") as fh:
            src = fh.read()
        n = src.count(old)
        events.append(
            {
                "kind": "text",
                "ok": marker in src or n == 1,
                "count": n,
                "file": "(file anchor missing)"
                if path == empty
                else os.path.basename(path),
                "anchor": old[:120],
            }
        )

    shim = types.ModuleType("_lib")
    shim.parse_args, shim.die, shim.find_one, shim.replace_once = (
        parse_args,
        die,
        find_one,
        replace_once,
    )
    sys.modules["_lib"] = shim

    roots = _scan_roots(dist, root)
    before = [tree_manifest(r) for r in roots]
    script = os.path.join(patches_dir, name, "patch.py")
    sys.argv = [script, "--dist", dist, "--root", root, "--mode", "check"]
    aborted = None
    try:
        runpy.run_path(script, run_name="__main__")
    except SystemExit as exc:
        if exc.code not in (0, None):
            aborted = f"script exited {exc.code}"
    except Exception as exc:  # noqa: BLE001 - any failure after a tolerated miss ends the census
        aborted = f"{type(exc).__name__}: {str(exc)[:120]}"

    modified = 0
    for scanned, was in zip(roots, before, strict=True):
        now = tree_manifest(scanned)
        modified += len(manifest_changes(was, now))
        # An entry that cannot be read cannot be proven unchanged: record it.
        for rel, detail in scan_errors(now):
            events.append({"kind": "scan", "ok": False, "path": rel, "detail": detail})
    return {"name": name, "events": events, "aborted": aborted, "modified": modified}


if __name__ == "__main__":
    sys.exit(main())
