#!/usr/bin/env python3
"""Refuse unsafe tar members, then extract into a destination directory.

Rejected: absolute paths, `..` segments, symbolic links, hard links, and
special files. Used by import-state.sh before staging a backup or a tree.
"""

from __future__ import annotations

import argparse
import sys
import tarfile
from pathlib import Path


def member_problem(member: tarfile.TarInfo) -> str | None:
    name = member.name.replace("\\", "/")
    if name.startswith("/") or (len(name) >= 2 and name[1] == ":"):
        return "absolute path"
    parts = [p for p in Path(name).parts if p not in ("", ".")]
    if ".." in parts or ".." in name.split("/"):
        return "parent path"
    if member.issym() or member.islnk():
        return "link"
    if member.isdev() or member.isfifo() or member.ischr() or member.isblk():
        return "special file"
    return None


def inspect(archive: str) -> list[tarfile.TarInfo]:
    with tarfile.open(archive, "r:*") as tf:
        members = tf.getmembers()
    problems = []
    for member in members:
        reason = member_problem(member)
        if reason:
            problems.append(f"{member.name!r}: {reason}")
    if problems:
        raise SystemExit("unsafe archive member: " + "; ".join(problems))
    return members


def extract(archive: str, dest: str) -> None:
    inspect(archive)
    dest_path = Path(dest)
    dest_path.mkdir(parents=True, exist_ok=True)
    with tarfile.open(archive, "r:*") as tf:
        tf.extractall(dest_path, filter="data")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    parser.add_argument("archive")
    parser.add_argument("dest", nargs="?")
    parser.add_argument(
        "--check",
        action="store_true",
        help="validate the listing and do not extract",
    )
    args = parser.parse_args(argv)
    try:
        if args.check:
            inspect(args.archive)
            return 0
        if not args.dest:
            parser.error("need dest unless --check")
        extract(args.archive, args.dest)
        return 0
    except SystemExit as err:
        if err.code in (0, None):
            return 0
        if isinstance(err.code, str):
            print(err.code, file=sys.stderr)
            return 2
        raise
    except (tarfile.TarError, OSError, ValueError) as err:
        print(f"cannot read archive: {err}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
