#!/usr/bin/env python3
"""regen-changed-packs.sh works from the repo root and from packs/."""

from __future__ import annotations

import hashlib
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
REGEN = Path(__file__).resolve().parent / "regen-changed-packs.sh"
BUILD = Path(__file__).resolve().parent / "build-pack.sh"
DIST_SHA = hashlib.sha256(b"plugin-dist\n").hexdigest()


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


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def pack_yaml(
    name: str,
    version: str,
    skill_sha: str,
    extends: str | None = None,
    dist: bool = False,
) -> str:
    lines = [f"name: {name}", f"version: {version}"]
    if extends:
        lines.append(f"extends: {extends}")
    lines.extend(
        [
            "files:",
            "  - path: skills/note.md",
            f"    sha256: {skill_sha}",
        ]
    )
    if dist:
        lines.extend(
            [
                "  - path: plugins/control-api/dist/index.js",
                f"    sha256: {DIST_SHA}",
            ]
        )
    lines.append("")
    return "\n".join(lines)


class RegenChangedPacksTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.repo = Path(self._tmp.name)
        run_git(self.repo, "init", "-b", "main")
        run_git(self.repo, "config", "user.name", "Pack Test")
        run_git(self.repo, "config", "user.email", "pack-test@example.com")
        write(self.repo / ".gitignore", "dist/\n")
        tools = self.repo / "packs" / "tools"
        tools.mkdir(parents=True)
        shutil.copy(REGEN, tools / "regen-changed-packs.sh")
        shutil.copy(BUILD, tools / "build-pack.sh")
        os.chmod(tools / "regen-changed-packs.sh", 0o755)
        os.chmod(tools / "build-pack.sh", 0o755)

        spoke_skill = self.repo / "packs" / "spoke-base" / "skills" / "note.md"
        hub_skill = self.repo / "packs" / "hub" / "skills" / "note.md"
        write(spoke_skill, "base\n")
        write(hub_skill, "hub\n")
        write(
            self.repo / "packs" / "spoke-base" / "pack.yaml",
            pack_yaml("spoke-base", "0.4.121", sha256_file(spoke_skill), dist=True),
        )
        write(
            self.repo / "packs" / "hub" / "pack.yaml",
            pack_yaml(
                "hub",
                "0.3.106",
                sha256_file(hub_skill),
                extends="spoke-base",
                dist=True,
            ),
        )
        dept_skill = (
            self.repo / "packs" / "departments" / "legal" / "skills" / "note.md"
        )
        tenant_skill = (
            self.repo / "packs" / "tenants" / "example" / "skills" / "note.md"
        )
        write(dept_skill, "legal\n")
        write(tenant_skill, "example\n")
        write(
            self.repo / "packs" / "departments" / "legal" / "pack.yaml",
            pack_yaml(
                "legal",
                "0.1.57",
                sha256_file(dept_skill),
                extends="spoke-base",
            ),
        )
        write(
            self.repo / "packs" / "tenants" / "example" / "pack.yaml",
            pack_yaml(
                "example",
                "0.2.10",
                sha256_file(tenant_skill),
                extends="spoke-base",
            ),
        )
        write(self.repo / "README.md", "packs\n")
        run_git(self.repo, "add", ".")
        run_git(self.repo, "commit", "-m", "base packs")
        run_git(self.repo, "branch", "base")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def regen(self, cwd: Path) -> subprocess.CompletedProcess[str]:
        script = self.repo / "packs" / "tools" / "regen-changed-packs.sh"
        return subprocess.run(
            ["bash", str(script), "base"],
            cwd=str(cwd),
            check=False,
            capture_output=True,
            text=True,
        )

    def version(self, pack: str) -> str:
        text = (self.repo / "packs" / pack / "pack.yaml").read_text(encoding="utf-8")
        for line in text.splitlines():
            if line.startswith("version:"):
                return line.split(":", 1)[1].strip()
        raise AssertionError(f"no version in {pack}")

    def manifest(self, pack: str) -> str:
        return (self.repo / "packs" / pack / "pack.yaml").read_text(encoding="utf-8")

    def change_spoke_base(self) -> None:
        write(self.repo / "packs" / "spoke-base" / "skills" / "note.md", "changed\n")
        run_git(self.repo, "add", ".")
        run_git(self.repo, "commit", "-m", "edit spoke-base")

    def test_runs_from_repository_root(self) -> None:
        self.change_spoke_base()
        result = self.regen(self.repo)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.version("spoke-base"), "0.4.122")
        self.assertNotIn("no changed packs", result.stdout)

    def test_runs_from_packs_directory(self) -> None:
        self.change_spoke_base()
        result = self.regen(self.repo / "packs")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.version("spoke-base"), "0.4.122")
        self.assertNotIn("no changed packs", result.stdout)

    def test_bumps_dependent_extends_pack(self) -> None:
        self.change_spoke_base()
        result = self.regen(self.repo)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.version("hub"), "0.3.107")
        self.assertIn("regen hub", result.stdout)

    def _assert_department_and_tenant_bumped(
        self, result: subprocess.CompletedProcess[str]
    ) -> None:
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.version("departments/legal"), "0.1.58")
        self.assertEqual(self.version("tenants/example"), "0.2.11")
        self.assertIn("regen departments/legal", result.stdout)
        self.assertIn("regen tenants/example", result.stdout)

    def test_bumps_department_and_tenant_packs_from_repository_root(self) -> None:
        self.change_spoke_base()
        self._assert_department_and_tenant_bumped(self.regen(self.repo))

    def test_bumps_department_and_tenant_packs_from_packs_directory(self) -> None:
        self.change_spoke_base()
        self._assert_department_and_tenant_bumped(self.regen(self.repo / "packs"))

    def test_preserves_gitignored_plugin_dist_entries(self) -> None:
        self.change_spoke_base()
        result = self.regen(self.repo)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        spoke = self.manifest("spoke-base")
        hub = self.manifest("hub")
        self.assertIn("path: plugins/control-api/dist/index.js", spoke)
        self.assertIn(f"sha256: {DIST_SHA}", spoke)
        self.assertIn("path: plugins/control-api/dist/index.js", hub)
        self.assertFalse(
            (
                self.repo / "packs" / "spoke-base" / "plugins" / "control-api" / "dist"
            ).exists()
        )

    def test_lint_packs_runs_these_tests(self) -> None:
        lint = (ROOT / "ci" / "lint.sh").read_text(encoding="utf-8")
        self.assertIn("test_regen_changed_packs.py", lint)


if __name__ == "__main__":
    unittest.main()
