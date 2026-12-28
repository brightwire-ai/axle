#!/usr/bin/env python3
"""Plan a publication snapshot from oss/SCRUB.md.

The shell entry point is export-snapshot.sh. This module parses scrub rows,
decides which paths stay out of the snapshot, removes those paths from a
checked-out tree, and writes the manifest. It does not read or print
SCRUB_DENYLIST values except to accept or reject the variable.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
from pathlib import Path

# Actions a file row in oss/SCRUB.md may name. Anything else is refused.
ACTIONS = frozenset({"drop", "move", "rewrite"})
ROW_RE = re.compile(r"^\|\s*`([^`]+)`\s*\|\s*([^|]+?)\s*\|\s*$")
SHA_RE = re.compile(r"^[0-9a-f]{40}$")


def die(message: str, code: int = 2) -> None:
    print(message, file=sys.stderr)
    raise SystemExit(code)


def safe_rel(path: str) -> bool:
    """A tracked path relative to the repository root, with no parent segments."""
    if path in ("", ".", ".."):
        return False
    if path.startswith("/") or "\\" in path:
        return False
    if any(char in path for char in ("\x00", "\n", "\r", "\t")):
        return False
    return all(part not in ("", ".", "..") for part in path.split("/"))


def is_private(path: str) -> bool:
    """Paths that stay in the private archive even when no scrub row names them."""
    return path == "oss" or path.startswith("oss/") or path == ".gitleaksignore"


def denylist_ok() -> None:
    if "SCRUB_DENYLIST" not in os.environ:
        die("SCRUB_DENYLIST is unset")
    text = os.environ["SCRUB_DENYLIST"].replace("\r\n", "\n").replace("\r", "\n")
    for line in text.split("\n"):
        if re.match(r"^\s*(#|$)", line):
            continue
        return
    die("SCRUB_DENYLIST has no expression")


def parse_rows(text: str) -> dict[str, str]:
    found: dict[str, str] = {}
    for raw in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        match = ROW_RE.match(raw.strip())
        if not match:
            continue
        path, action = match.group(1), match.group(2).strip()
        if not safe_rel(path):
            die("scrub row is not a safe relative path")
        if action not in ACTIONS:
            die("scrub row is not a drop, move, or rewrite action")
        if path in found and found[path] != action:
            die("scrub row repeats a path with a different action")
        found[path] = action
    return found


def parse_prefixes(text: str) -> list[str]:
    """Directory prefixes from exclude-prefixes.txt. Each entry ends with /."""
    found: list[str] = []
    for raw in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        bare = line.rstrip("/")
        if not safe_rel(bare):
            die("exclude prefix is not a safe relative path")
        prefix = bare + "/"
        if prefix not in found:
            found.append(prefix)
    return found


def matches_prefix(path: str, prefixes: list[str]) -> bool:
    for prefix in prefixes:
        bare = prefix[:-1]
        if path == bare or path.startswith(prefix):
            return True
    return False


def exclusions(
    rows: dict[str, str], source: list[str], prefixes: list[str]
) -> list[tuple[str, str]]:
    """Paths left out of the snapshot, as (reason, path), sorted by path."""
    excluded: dict[str, str] = {}
    for path in source:
        if not safe_rel(path):
            die("source path is not a safe relative path")
        if is_private(path):
            excluded[path] = "private"
        elif matches_prefix(path, prefixes):
            excluded[path] = "excluded"
    for path, action in rows.items():
        if action == "rewrite":
            if is_private(path):
                excluded[path] = "private"
            elif matches_prefix(path, prefixes):
                excluded[path] = "excluded"
            continue
        # drop and move. A private path that also has a row keeps that reason,
        # and a path under an exclusion prefix keeps reason "excluded".
        if matches_prefix(path, prefixes) and not is_private(path):
            excluded[path] = "excluded"
            continue
        excluded[path] = action
    return [(excluded[path], path) for path in sorted(excluded)]


def read_nul(path: Path) -> list[str]:
    data = path.read_bytes()
    if not data:
        return []
    if data.endswith(b"\0"):
        data = data[:-1]
    return [part.decode("utf-8") for part in data.split(b"\0")]


def read_exclusions(path: Path) -> list[tuple[str, str]]:
    rows: list[tuple[str, str]] = []
    text = path.read_text(encoding="utf-8")
    if not text:
        return rows
    for line in text.split("\n"):
        if not line:
            continue
        reason, rel = line.split("\t", 1)
        if reason not in ("drop", "move", "private", "excluded") or not safe_rel(rel):
            die("exclusion list has an unsafe row")
        rows.append((reason, rel))
    return rows


def _inside(root: Path, path: Path) -> bool:
    try:
        path.relative_to(root)
    except ValueError:
        return False
    return True


def locate(root: Path, rel: str) -> Path:
    """Resolve rel inside root. A final symlink is returned unfollowed."""
    if not safe_rel(rel):
        die("scrub path is not a safe relative path")
    root_resolved = root.resolve()
    current = root_resolved
    parts = Path(rel).parts
    for index, part in enumerate(parts):
        current = current / part
        final = index == len(parts) - 1
        if current.is_symlink():
            if final:
                return current
            followed = current.resolve()
            if not _inside(root_resolved, followed):
                die("scrub path leaves the snapshot")
            current = followed
            continue
        if final and current.exists() and not _inside(root_resolved, current.resolve()):
            die("scrub path leaves the snapshot")
    return current


def removal_targets(paths: list[str]) -> list[str]:
    """Collapse oss/ entries to the oss directory. Other paths stay as named."""
    targets: list[str] = []
    saw_oss = False
    for path in paths:
        if path == "oss" or path.startswith("oss/"):
            saw_oss = True
            continue
        targets.append(path)
    if saw_oss:
        targets.append("oss")
    return targets


def prune_empty_dirs(root_resolved: Path, start: Path) -> None:
    """Remove directories left empty after a file or directory was removed."""
    current = start
    while current != root_resolved:
        if not _inside(root_resolved, current):
            die("scrub path leaves the snapshot")
        if current.is_symlink() or not current.is_dir():
            return
        if any(current.iterdir()):
            return
        parent = current.parent
        current.rmdir()
        current = parent


def apply_removals(root: Path, rows: list[tuple[str, str]]) -> None:
    excluded = {path for _, path in rows}
    targets = removal_targets(sorted(excluded))
    located = [locate(root, rel) for rel in targets]
    root_resolved = root.resolve()
    for target in located:
        if not target.exists() and not target.is_symlink():
            continue
        parent = target.parent
        if target.is_symlink() or target.is_file():
            target.unlink()
            prune_empty_dirs(root_resolved, parent.resolve())
            continue
        if not target.is_dir():
            die("scrub path is not a file or directory")
        for child in target.rglob("*"):
            if child.is_symlink() or not child.is_file():
                continue
            try:
                rel_child = child.relative_to(root_resolved).as_posix()
            except ValueError:
                die("scrub path leaves the snapshot")
            if rel_child not in excluded and not is_private(rel_child):
                die("refusing to remove a directory that still holds a kept file")
        shutil.rmtree(target)
        prune_empty_dirs(root_resolved, parent.resolve())


def area_of(path: str) -> str:
    if "/" not in path:
        return "(root)"
    return path.split("/", 1)[0]


def counts_by(paths: list[str]) -> dict[str, int]:
    counts: dict[str, int] = {}
    for path in paths:
        area = area_of(path)
        counts[area] = counts.get(area, 0) + 1
    return dict(sorted(counts.items()))


def write_manifest(
    output: Path,
    source_commit: str,
    snapshot_commit: str,
    source_paths: list[str],
    included: list[str],
    rows: list[tuple[str, str]],
) -> None:
    if not SHA_RE.fullmatch(source_commit) or not SHA_RE.fullmatch(snapshot_commit):
        die("manifest commits must be full hashes")
    included_set = set(included)
    excluded_paths = {path for _, path in rows}
    overlap = included_set & excluded_paths
    if overlap:
        die("a path is both included and excluded")
    lost = set(source_paths) - included_set - excluded_paths
    if lost:
        die("tracked paths were neither included nor excluded")
    extra = included_set - set(source_paths)
    if extra:
        die("snapshot contains a path that was not in the source tree")
    reasons: dict[str, int] = {}
    excluded = [{"path": path, "reason": reason} for reason, path in rows]
    for reason, _path in rows:
        reasons[reason] = reasons.get(reason, 0) + 1
    included_sorted = sorted(included_set)
    document = {
        "excluded": excluded,
        "excluded_by_area": counts_by([path for _, path in rows]),
        "excluded_by_reason": dict(sorted(reasons.items())),
        "excluded_count": len(rows),
        "gitleaks": "pass",
        "included": included_sorted,
        "included_by_area": counts_by(included_sorted),
        "included_count": len(included_sorted),
        "scan": "pass",
        "schema": 1,
        "snapshot": snapshot_commit,
        "source": source_commit,
    }
    output.write_text(json.dumps(document, indent=2) + "\n", encoding="utf-8")


def gitleaks_summary(report: Path, root: Path) -> int:
    if not report.is_file():
        die("gitleaks reported a finding without a report", 1)
    data = json.loads(report.read_text(encoding="utf-8") or "[]")
    if isinstance(data, dict):
        data = data.get("findings", [])
    if not isinstance(data, list):
        die("gitleaks report is not a list", 1)
    root_text = str(root.resolve()) + os.sep
    for item in data:
        if not isinstance(item, dict):
            continue
        file_name = str(item.get("File") or "")
        if file_name.startswith(root_text):
            file_name = file_name[len(root_text) :]
        line = item.get("StartLine") or 0
        rule = item.get("RuleID") or "finding"
        print(f"{file_name}:{line}:{rule}")
    if data:
        return 1
    return 0


def outside_source(root: str, out: str) -> int:
    root_path = Path(root).resolve()
    out_path = Path(out).resolve()
    if out_path == root_path or root_path in out_path.parents:
        return 2
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="export_plan.py")
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("denylist")

    exc = sub.add_parser("exclusions")
    exc.add_argument("--scrub", type=Path, required=True)
    exc.add_argument("--source", type=Path, required=True)
    exc.add_argument("--prefixes", type=Path, required=True)
    exc.add_argument("--output", type=Path, required=True)

    rem = sub.add_parser("remove")
    rem.add_argument("--root", type=Path, required=True)
    rem.add_argument("--exclusions", type=Path, required=True)

    man = sub.add_parser("manifest")
    man.add_argument("--source-commit", required=True)
    man.add_argument("--snapshot-commit", required=True)
    man.add_argument("--source-paths", type=Path, required=True)
    man.add_argument("--included", type=Path, required=True)
    man.add_argument("--exclusions", type=Path, required=True)
    man.add_argument("--output", type=Path, required=True)

    summary = sub.add_parser("gitleaks-summary")
    summary.add_argument("--report", type=Path, required=True)
    summary.add_argument("--root", type=Path, required=True)

    place = sub.add_parser("outside")
    place.add_argument("--root", required=True)
    place.add_argument("--out", required=True)

    args = parser.parse_args(argv)
    if args.cmd == "denylist":
        denylist_ok()
        return 0
    if args.cmd == "exclusions":
        rows = parse_rows(args.scrub.read_text(encoding="utf-8"))
        prefixes = parse_prefixes(args.prefixes.read_text(encoding="utf-8"))
        chosen = exclusions(rows, read_nul(args.source), prefixes)
        lines = [f"{reason}\t{path}" for reason, path in chosen]
        text = "\n".join(lines)
        if text:
            text += "\n"
        args.output.write_text(text, encoding="utf-8")
        return 0
    if args.cmd == "remove":
        apply_removals(args.root, read_exclusions(args.exclusions))
        return 0
    if args.cmd == "manifest":
        write_manifest(
            args.output,
            args.source_commit,
            args.snapshot_commit,
            read_nul(args.source_paths),
            read_nul(args.included),
            read_exclusions(args.exclusions),
        )
        return 0
    if args.cmd == "gitleaks-summary":
        return gitleaks_summary(args.report, args.root)
    if args.cmd == "outside":
        return outside_source(args.root, args.out)
    die("unknown command")
    return 2


if __name__ == "__main__":
    sys.exit(main())
