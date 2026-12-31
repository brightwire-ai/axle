#!/usr/bin/env python3
"""Require a changed pack version to advance past the base branch.

Concurrent pull requests bump pack.yaml from the same base, so two branches
can pick the same next version. This check looks at packs this branch changed
relative to the merge base, including packs that extend a changed pack, and
fails when the working-tree version is not strictly greater than the version
on the base branch.

When the base ref or merge base is missing (a shallow checkout, for example),
the check prints a skip note and exits 0.

    packs/tools/check-pack-version-advance.py [--base REF] [--root DIR]
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
from pathlib import Path

PLAIN_VERSION_RE = re.compile(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")
PACK_GLOBS = (
    "packs/spoke-base/pack.yaml",
    "packs/hub/pack.yaml",
    "packs/hub-customer/pack.yaml",
    "packs/departments/*/pack.yaml",
)


def git(
    root: Path, *args: str, check: bool = False
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-C", str(root), *args],
        check=check,
        capture_output=True,
        text=True,
    )


def skip(reason: str) -> int:
    print(f"pack-version-advance: skip ({reason})")
    return 0


def parse_version(text: str | None) -> tuple[int, int, int] | None:
    if not text:
        return None
    match = PLAIN_VERSION_RE.match(text)
    if not match:
        return None
    return tuple(int(part) for part in match.groups())  # type: ignore[return-value]


def top_level_field(text: str, key: str) -> str | None:
    prefix = f"{key}:"
    for line in text.splitlines():
        if not line.startswith(prefix):
            continue
        value = line[len(prefix) :].strip().split()
        return value[0] if value else None
    return None


def pack_dirs(root: Path) -> list[Path]:
    found: list[Path] = []
    for pattern in PACK_GLOBS:
        for manifest in sorted(root.glob(pattern)):
            found.append(manifest.parent)
    return found


def rel_pack(root: Path, pack: Path) -> str:
    return pack.relative_to(root).as_posix()


def read_worktree_manifest(pack: Path) -> str | None:
    path = pack / "pack.yaml"
    if not path.is_file():
        return None
    return path.read_text(encoding="utf-8")


def show_manifest(root: Path, ref: str, pack_rel: str) -> str | None:
    result = git(root, "show", f"{ref}:{pack_rel}/pack.yaml")
    if result.returncode != 0:
        return None
    return result.stdout


def resolve_base(root: Path, explicit: str | None) -> str | None:
    if explicit:
        probe = git(root, "rev-parse", "--verify", "--quiet", f"{explicit}^{{commit}}")
        return explicit if probe.returncode == 0 else None

    candidates: list[str] = []
    env_base = os.environ.get("AXLE_PACK_VERSION_BASE", "").strip()
    if env_base:
        candidates.append(env_base)
    github_base = os.environ.get("GITHUB_BASE_REF", "").strip()
    if github_base:
        candidates.append(f"origin/{github_base}")
        candidates.append(github_base)
    candidates.extend(["origin/main", "main"])

    seen: set[str] = set()
    for candidate in candidates:
        if candidate in seen:
            continue
        seen.add(candidate)
        probe = git(root, "rev-parse", "--verify", "--quiet", f"{candidate}^{{commit}}")
        if probe.returncode == 0:
            return candidate

    fetch_names = []
    if github_base:
        fetch_names.append(github_base)
    fetch_names.append("main")
    for name in fetch_names:
        git(root, "fetch", "--no-tags", "origin", name)
        probe = git(
            root, "rev-parse", "--verify", "--quiet", f"origin/{name}^{{commit}}"
        )
        if probe.returncode == 0:
            return f"origin/{name}"
    return None


def merge_base(root: Path, base: str) -> str | None:
    result = git(root, "merge-base", "HEAD", base)
    if result.returncode == 0 and result.stdout.strip():
        return result.stdout.strip()
    # Shallow CI checkouts often cannot name a merge base until history is fetched.
    git(root, "fetch", "--no-tags", "--deepen=200", "origin")
    result = git(root, "merge-base", "HEAD", base)
    if result.returncode == 0 and result.stdout.strip():
        return result.stdout.strip()
    return None


def changed_paths(root: Path, merge: str) -> set[str]:
    result = git(root, "diff", "--name-only", merge)
    paths = {line for line in result.stdout.splitlines() if line}
    untracked = git(root, "ls-files", "--others", "--exclude-standard")
    paths.update(line for line in untracked.stdout.splitlines() if line)
    return paths


def pack_touched(pack_rel: str, paths: set[str]) -> bool:
    prefix = pack_rel + "/"
    return any(path == pack_rel or path.startswith(prefix) for path in paths)


def extends_name(manifest: str | None) -> str | None:
    if not manifest:
        return None
    return top_level_field(manifest, "extends")


def finding(pack_rel: str, message: str) -> str:
    return f"{pack_rel}/pack.yaml:1: {message}"


def check(root: Path, base_ref: str | None) -> int:
    if not (root / "packs").is_dir():
        return skip("no packs directory")
    if git(root, "rev-parse", "--is-inside-work-tree").returncode != 0:
        return skip("not a git checkout")

    base = resolve_base(root, base_ref)
    if base is None:
        wanted = base_ref or "a base ref"
        return skip(f"{wanted} is not available")

    merged = merge_base(root, base)
    if merged is None:
        return skip(f"merge base with {base} is not available")

    packs = pack_dirs(root)
    manifests = {rel_pack(root, pack): read_worktree_manifest(pack) for pack in packs}
    paths = changed_paths(root, merged)

    selected: set[str] = set()
    for pack_rel, manifest in manifests.items():
        if manifest is None:
            continue
        if pack_touched(pack_rel, paths):
            selected.add(pack_rel)

    changed = True
    while changed:
        changed = False
        selected_names = {Path(item).name for item in selected}
        for pack_rel, manifest in manifests.items():
            if pack_rel in selected or manifest is None:
                continue
            parent = extends_name(manifest)
            if parent and (parent in selected_names or parent in selected):
                selected.add(pack_rel)
                changed = True

    findings: list[str] = []
    for pack_rel in sorted(selected):
        manifest = manifests.get(pack_rel)
        if manifest is None:
            continue
        current_text = top_level_field(manifest, "version")
        current = parse_version(current_text)
        base_manifest = show_manifest(root, base, pack_rel)
        if base_manifest is None:
            continue
        base_text = top_level_field(base_manifest, "version")
        base_version = parse_version(base_text)
        if current is None:
            findings.append(
                finding(
                    pack_rel,
                    f"version {current_text!r} is not a plain X.Y.Z version",
                )
            )
            continue
        if base_version is None:
            findings.append(
                finding(
                    pack_rel,
                    f"base version {base_text!r} is not a plain X.Y.Z version",
                )
            )
            continue
        if current <= base_version:
            findings.append(
                finding(
                    pack_rel,
                    "changed pack version "
                    f"{current_text} is not strictly greater than {base} "
                    f"version {base_text}; rebase onto the base branch and "
                    "rerun packs/tools/regen-changed-packs.sh",
                )
            )

    if findings:
        print("\n".join(findings))
        return 1
    print("pack-version-advance ok")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", help="base branch or commit to compare against")
    parser.add_argument(
        "--root",
        default=str(Path(__file__).resolve().parents[2]),
        help="repository root (default: the checkout that contains packs/)",
    )
    args = parser.parse_args(argv)
    return check(Path(args.root).resolve(), args.base)


if __name__ == "__main__":
    sys.exit(main())
