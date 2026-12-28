#!/usr/bin/env python3
"""Content manifest of a directory tree, and the difference between two.

The anchor check must not change the package it reads. A modification time is
not proof of that: a script can rewrite a file and restore its timestamps, and
an unrelated file can carry a timestamp in the future. This module compares
content instead. One manifest entry per path under the root, keyed by the
path relative to the root with "/" separators:

  ("dir", mode)                  a directory
  ("file", mode, size, sha256)   a regular file, hashed in full
  ("link", target)               a symbolic link, never followed
  ("other", mode)                anything else (socket, device, fifo)
  ("error", detail)              an entry that could not be read

Standard library only.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import stat
import sys

Manifest = dict[str, tuple]
JS_SUFFIXES = (".js", ".mjs", ".cjs")


def _file_sha256(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _error(exc: OSError) -> tuple:
    return ("error", f"{type(exc).__name__}: {exc.strerror or 'unreadable'}")


def _entry(path: str) -> tuple:
    try:
        st = os.lstat(path)
        mode = stat.S_IMODE(st.st_mode)
        if stat.S_ISLNK(st.st_mode):
            return ("link", os.readlink(path))
        if stat.S_ISDIR(st.st_mode):
            return ("dir", mode)
        if stat.S_ISREG(st.st_mode):
            return ("file", mode, st.st_size, _file_sha256(path))
        return ("other", mode)
    except OSError as exc:
        return _error(exc)


def tree_manifest(root: str) -> Manifest:
    """Manifest of every path under root. The root itself is the entry "."."""
    manifest: Manifest = {".": _entry(root)}
    pending = [(root, "")]
    while pending:
        directory, prefix = pending.pop()
        try:
            names = sorted(os.listdir(directory))
        except OSError as exc:
            manifest[prefix.rstrip("/") or "."] = _error(exc)
            continue
        for name in names:
            path = os.path.join(directory, name)
            rel = prefix + name
            entry = manifest[rel] = _entry(path)
            if entry[0] == "dir":
                pending.append((path, rel + "/"))
    return manifest


def manifest_changes(before: Manifest, after: Manifest) -> list[str]:
    """Sorted "added|removed|changed: <path>" lines; empty when the trees match."""
    changes = []
    for rel in sorted(before.keys() | after.keys()):
        if rel not in before:
            changes.append(f"added: {rel}")
        elif rel not in after:
            changes.append(f"removed: {rel}")
        elif before[rel] != after[rel]:
            changes.append(f"changed: {rel}")
    return changes


def scan_errors(manifest: Manifest) -> list[tuple[str, str]]:
    """(path, detail) for every entry that could not be read."""
    return [(rel, e[1]) for rel, e in sorted(manifest.items()) if e[0] == "error"]


def _report_scan_errors(label: str, manifest: Manifest) -> bool:
    errors = scan_errors(manifest)
    if not errors:
        return False
    for rel, detail in errors:
        print(f"scan error in {label}: {rel}: {detail}", file=sys.stderr)
    return True


def write_manifest(root: str, out_path: str) -> Manifest:
    """Snapshot root and write its manifest as JSON to out_path."""
    manifest = tree_manifest(root)
    errors = scan_errors(manifest)
    if errors:
        summary = ", ".join(f"{rel}: {detail}" for rel, detail in errors)
        raise RuntimeError(f"unreadable entries in {root}: {summary}")
    payload = {rel: list(entry) for rel, entry in sorted(manifest.items())}
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh)
    return manifest


def read_manifest(path: str) -> Manifest:
    """Load a manifest JSON file written by write_manifest."""
    with open(path, encoding="utf-8") as fh:
        raw = json.load(fh)
    return {rel: tuple(entry) for rel, entry in raw.items()}


def changed_dist_modules(before: Manifest, after: Manifest) -> list[str]:
    """Sorted dist/ JS module paths added or changed in after."""
    modules = []
    for rel in sorted(before.keys() | after.keys()):
        if before.get(rel) == after.get(rel):
            continue
        entry = after.get(rel)
        if entry is None or entry[0] != "file":
            continue
        if not rel.startswith("dist/"):
            continue
        if "node_modules" in rel.split("/"):
            continue
        if not rel.endswith(JS_SUFFIXES):
            continue
        modules.append(rel)
    return modules


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Content manifest snapshot, diff, and changed-module listing."
    )
    sub = parser.add_subparsers(dest="cmd", required=True)

    snap = sub.add_parser("snapshot", help="Write a JSON content manifest for a tree.")
    snap.add_argument("root")
    snap.add_argument("out_json")

    diff = sub.add_parser("diff", help="Compare two JSON content manifests.")
    diff.add_argument("before_json")
    diff.add_argument("after_json")

    mods = sub.add_parser(
        "changed-modules",
        help="List added/changed JS module files under dist/ between two manifests.",
    )
    mods.add_argument("--null", action="store_true", help="NUL-delimit output paths.")
    mods.add_argument("before_json")
    mods.add_argument("after_json")

    args = parser.parse_args(argv)
    if args.cmd == "snapshot":
        manifest = tree_manifest(args.root)
        if _report_scan_errors(args.root, manifest):
            return 2
        payload = {rel: list(entry) for rel, entry in sorted(manifest.items())}
        with open(args.out_json, "w", encoding="utf-8") as fh:
            json.dump(payload, fh)
        return 0

    before = read_manifest(args.before_json)
    after = read_manifest(args.after_json)
    if _report_scan_errors(args.before_json, before) or _report_scan_errors(
        args.after_json, after
    ):
        return 2

    if args.cmd == "diff":
        changes = manifest_changes(before, after)
        for line in changes:
            print(line)
        return 1 if changes else 0

    end = "\0" if args.null else "\n"
    for rel in changed_dist_modules(before, after):
        sys.stdout.write(rel + end)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
