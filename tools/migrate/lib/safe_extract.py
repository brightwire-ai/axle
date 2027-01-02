#!/usr/bin/env python3
"""Refuse unsafe tar members, then extract into a destination directory.

Rejected: absolute paths, `..` members, absolute symlinks, symlink or hard-link
targets that escape the extraction root, and device/fifo entries. Relative
symlinks whose lexical target stays inside the root are kept, including
dangling links. Regular files are written with O_NOFOLLOW, and no member is
written through an extracted symlink.
"""

from __future__ import annotations

import argparse
import os
import stat
import sys
import tarfile
from pathlib import Path


def _norm_member(name: str) -> str:
    name = name.replace("\\", "/")
    while name.startswith("./"):
        name = name[2:]
    return name


def lexical_join(base: str, rel: str) -> str | None:
    """Join rel onto base and normalize . / .. without touching the filesystem."""
    if rel.startswith("/") or (len(rel) >= 2 and rel[1] == ":"):
        return None
    parts = [p for p in base.split("/") if p not in ("", ".")]
    for part in rel.replace("\\", "/").split("/"):
        if part in ("", "."):
            continue
        if part == "..":
            if not parts:
                return None
            parts.pop()
            continue
        parts.append(part)
    return "/".join(parts)


def member_problem(member: tarfile.TarInfo) -> str | None:
    name = member.name.replace("\\", "/")
    if name.startswith("/") or (len(name) >= 2 and name[1] == ":"):
        return "absolute path"
    parts = [p for p in Path(name).parts if p not in ("", ".")]
    if ".." in parts or ".." in name.split("/"):
        return "parent path"
    if member.isdev() or member.isfifo() or member.ischr() or member.isblk():
        return "special file"
    if member.issym():
        target = member.linkname.replace("\\", "/")
        if target.startswith("/") or (len(target) >= 2 and target[1] == ":"):
            return "absolute symlink"
        parent = "/".join(_norm_member(name).split("/")[:-1])
        if lexical_join(parent, target) is None:
            return "symlink escapes extraction root"
        return None
    if member.islnk():
        target = member.linkname.replace("\\", "/")
        if target.startswith("/") or (len(target) >= 2 and target[1] == ":"):
            return "hard link escapes extraction root"
        if lexical_join("", target) is None:
            return "hard link escapes extraction root"
        return None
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


def _parents_are_real_dirs(root: Path, rel: str) -> None:
    current = root
    parts = [p for p in rel.split("/") if p not in ("", ".")]
    for part in parts[:-1]:
        current = current / part
        if current.is_symlink():
            raise SystemExit(f"unsafe archive member: {rel!r}: parent is a symlink")
        if current.exists() and not current.is_dir():
            raise SystemExit(
                f"unsafe archive member: {rel!r}: parent is not a directory"
            )
        current.mkdir(exist_ok=True)


def extract(archive: str, dest: str) -> None:
    inspect(archive)
    dest_path = Path(dest)
    dest_path.mkdir(parents=True, exist_ok=True)
    if dest_path.is_symlink():
        raise SystemExit("extraction root must not be a symlink")
    with tarfile.open(archive, "r:*") as tf:
        for member in tf.getmembers():
            rel = _norm_member(member.name)
            if not rel:
                continue
            _parents_are_real_dirs(dest_path, rel)
            target = dest_path / rel
            if member.isdir():
                if target.is_symlink():
                    raise SystemExit(
                        f"unsafe archive member: {rel!r}: parent is a symlink"
                    )
                target.mkdir(exist_ok=True)
                continue
            if member.issym():
                if target.exists() or target.is_symlink():
                    target.unlink()
                os.symlink(member.linkname, target)
                continue
            if member.islnk():
                src_rel = lexical_join("", member.linkname.replace("\\", "/"))
                if src_rel is None:
                    raise SystemExit(
                        f"unsafe archive member: {rel!r}: hard link escapes extraction root"
                    )
                src = dest_path / src_rel
                if src.is_symlink() or not src.is_file():
                    raise SystemExit(
                        f"unsafe archive member: {rel!r}: hard link target missing"
                    )
                if target.exists() or target.is_symlink():
                    target.unlink()
                os.link(src, target, follow_symlinks=False)
                continue
            if not member.isreg():
                raise SystemExit(f"unsafe archive member: {rel!r}: special file")
            flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
            if hasattr(os, "O_NOFOLLOW"):
                flags |= os.O_NOFOLLOW
            fd = os.open(target, flags, 0o644)
            try:
                extracted = tf.extractfile(member)
                data = extracted.read() if extracted is not None else b""
                os.write(fd, data)
                os.fchmod(fd, stat.S_IMODE(member.mode) or 0o644)
            finally:
                os.close(fd)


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
