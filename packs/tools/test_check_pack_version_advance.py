#!/usr/bin/env python3
"""A changed pack must carry a version strictly greater than the base branch."""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CHECK = Path(__file__).resolve().parent / "check-pack-version-advance.py"


def run_git(
    repo: Path, *args: str, check: bool = True
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-C", str(repo), *args],
        check=check,
        capture_output=True,
        text=True,
    )


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def pack_yaml(
    name: str, version: str, extends: str | None = None, extra: str = ""
) -> str:
    lines = [f"name: {name}", f"version: {version}"]
    if extends:
        lines.append(f"extends: {extends}")
    if extra:
        lines.append(extra.rstrip())
    lines.append("")
    return "\n".join(lines)


class PackVersionAdvanceTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.repo = Path(self._tmp.name)
        run_git(self.repo, "init", "-b", "main")
        run_git(self.repo, "config", "user.name", "Pack Test")
        run_git(self.repo, "config", "user.email", "pack-test@example.com")
        write(
            self.repo / "packs" / "spoke-base" / "pack.yaml",
            pack_yaml("spoke-base", "0.4.121"),
        )
        write(self.repo / "packs" / "spoke-base" / "skills" / "note.md", "base\n")
        write(
            self.repo / "packs" / "hub" / "pack.yaml",
            pack_yaml("hub", "0.3.106", extends="spoke-base"),
        )
        write(self.repo / "packs" / "hub" / "skills" / "note.md", "hub\n")
        write(self.repo / "README.md", "packs\n")
        run_git(self.repo, "add", ".")
        run_git(self.repo, "commit", "-m", "base packs")
        run_git(self.repo, "branch", "base")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def check(
        self, *extra: str, env: dict[str, str] | None = None
    ) -> subprocess.CompletedProcess[str]:
        cmd = [sys.executable, str(CHECK), "--root", str(self.repo), *extra]
        merged = os.environ.copy()
        if env:
            merged.update(env)
        return subprocess.run(
            cmd, check=False, capture_output=True, text=True, env=merged
        )

    def commit_all(self, message: str) -> None:
        run_git(self.repo, "add", ".")
        run_git(self.repo, "commit", "-m", message)

    def test_changed_pack_with_unchanged_version_fails(self) -> None:
        write(self.repo / "packs" / "spoke-base" / "skills" / "note.md", "changed\n")
        self.commit_all("edit spoke-base without bump")
        result = self.check("--base", "base")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("spoke-base", result.stdout + result.stderr)
        self.assertIn("0.4.121", result.stdout + result.stderr)

    def test_changed_pack_with_increased_version_passes(self) -> None:
        write(self.repo / "packs" / "spoke-base" / "skills" / "note.md", "changed\n")
        write(
            self.repo / "packs" / "spoke-base" / "pack.yaml",
            pack_yaml("spoke-base", "0.4.122"),
        )
        write(
            self.repo / "packs" / "hub" / "pack.yaml",
            pack_yaml("hub", "0.3.107", extends="spoke-base"),
        )
        self.commit_all("edit spoke-base and bump derived pack")
        result = self.check("--base", "base")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_unchanged_pack_passes(self) -> None:
        write(self.repo / "README.md", "docs only\n")
        self.commit_all("docs only")
        result = self.check("--base", "base")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_derived_pack_without_bump_fails_when_parent_changed(self) -> None:
        write(self.repo / "packs" / "spoke-base" / "skills" / "note.md", "changed\n")
        write(
            self.repo / "packs" / "spoke-base" / "pack.yaml",
            pack_yaml("spoke-base", "0.4.122"),
        )
        self.commit_all("parent bump without derived bump")
        result = self.check("--base", "base")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("hub", result.stdout + result.stderr)

    def test_reused_base_branch_version_fails_after_main_moves(self) -> None:
        run_git(self.repo, "checkout", "-b", "pr")
        write(self.repo / "packs" / "spoke-base" / "skills" / "note.md", "from-a\n")
        write(
            self.repo / "packs" / "spoke-base" / "pack.yaml",
            pack_yaml("spoke-base", "0.4.122"),
        )
        write(
            self.repo / "packs" / "hub" / "pack.yaml",
            pack_yaml("hub", "0.3.107", extends="spoke-base"),
        )
        self.commit_all("branch a bumps to 0.4.122")
        run_git(self.repo, "checkout", "main")
        write(self.repo / "packs" / "spoke-base" / "skills" / "note.md", "from-b\n")
        write(
            self.repo / "packs" / "spoke-base" / "pack.yaml",
            pack_yaml("spoke-base", "0.4.122"),
        )
        write(
            self.repo / "packs" / "hub" / "pack.yaml",
            pack_yaml("hub", "0.3.107", extends="spoke-base"),
        )
        self.commit_all("main now has 0.4.122")
        run_git(self.repo, "branch", "-f", "base", "HEAD")
        run_git(self.repo, "checkout", "pr")
        result = self.check("--base", "base")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("0.4.122", result.stdout + result.stderr)

    def test_missing_base_ref_skips_cleanly(self) -> None:
        write(self.repo / "packs" / "spoke-base" / "skills" / "note.md", "changed\n")
        self.commit_all("edit without bump")
        result = self.check("--base", "does-not-exist")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertRegex(
            (result.stdout + result.stderr).lower(),
            r"skip",
        )

    def test_lint_packs_invokes_the_check(self) -> None:
        lint = (ROOT / "ci" / "lint.sh").read_text(encoding="utf-8")
        self.assertIn("check-pack-version-advance.py", lint)


if __name__ == "__main__":
    sys.exit(unittest.main())
