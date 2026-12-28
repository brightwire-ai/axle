#!/usr/bin/env python3
"""Prefer Node's native fetch in vendored gaxios (see README.md)."""
import glob
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import die, parse_args, replace_once  # noqa: E402

MARKER = "/* axle gaxios-native-fetch */"
OLD = (
    "            ? window.fetch\n"
    "            : (await import('node-fetch')).default;"
)
NEW = (
    "            ? window.fetch\n"
    "            : (globalThis.fetch ? globalThis.fetch.bind(globalThis) "
    f": (await import('node-fetch')).default); {MARKER}"
)


def main() -> None:
    a = parse_args("gaxios native fetch")
    root = a.root or os.path.dirname(a.dist)
    targets = sorted(glob.glob(os.path.join(root, "node_modules", "**", "gaxios", "build", "*", "src", "gaxios.js"), recursive=True))
    if not targets:
        die(f"no gaxios build found under {root}/node_modules; drop this patch from enabled.txt if gaxios is gone")
    for t in targets:
        replace_once(t, OLD, NEW, MARKER, a.mode)


if __name__ == "__main__":
    main()
