#!/usr/bin/env python3
"""The real-name checks read SCRUB_DENYLIST, skip with a note when it is unset, and never print matches.

Fake values only. Covers ci/private_denylist.sh (the layering guard's real-name step, which runs
tools/oss/scan.sh) and packs/tools/lint-skill.sh.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FAKE = "# fake list for tests\n\nfakepilot-co\r\nzz-second-fake\n"


def run(
    cmd: list[str], cwd: Path, value: str | None
) -> subprocess.CompletedProcess[str]:
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in {"SCRUB_DENYLIST", "GITHUB_ACTIONS"}
    }
    if value is not None:
        env["SCRUB_DENYLIST"] = value
    return subprocess.run(
        cmd, cwd=cwd, env=env, capture_output=True, text=True, check=False
    )


class LayeringRealNameStepTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = Path(self.tmp.name)
        for rel in ("ci/private_denylist.sh", "tools/oss/scan.sh"):
            (self.repo / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(ROOT / rel, self.repo / rel)
        (self.repo / "core").mkdir()
        (self.repo / "core" / "clean.txt").write_text("tenant: example-tenant\n")
        subprocess.run(["git", "init", "-q"], cwd=self.repo, check=True)
        subprocess.run(["git", "add", "-A"], cwd=self.repo, check=True)

    def tearDown(self):
        self.tmp.cleanup()

    def step(self, value: str | None) -> subprocess.CompletedProcess[str]:
        return run(["bash", "ci/private_denylist.sh"], self.repo, value)

    def test_unset_or_empty_passes_with_a_note_and_does_not_claim_the_check(self):
        for value in (None, ""):
            r = self.step(value)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn("real-name check did not run", r.stdout)
            self.assertNotIn("real-name check ok", r.stdout)

    def test_set_and_clean_passes(self):
        r = self.step(FAKE)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("real-name check ok (SCRUB_DENYLIST)", r.stdout)

    def test_set_and_matching_fails_with_path_and_line_only(self):
        (self.repo / "core" / "hit.txt").write_text(
            "a\nowner: FAKEPILOT-CO fakepilot-co ops\n"
        )
        (self.repo / "core" / "zz-second-fake.md").write_text("generic\n")
        subprocess.run(["git", "add", "-A"], cwd=self.repo, check=True)
        r = self.step(FAKE)
        self.assertEqual(r.returncode, 1)
        self.assertIn("core/hit.txt:2:", r.stdout)
        self.assertIn("core/zz-second-fake.md:1:", r.stdout)
        self.assertNotIn("owner", r.stdout + r.stderr)

    def test_set_but_unusable_fails_closed_without_echoing(self):
        for value in ("# comment only\n", "fake-(unclosed"):
            r = self.step(value)
            self.assertEqual(r.returncode, 1, value)
            self.assertNotIn("unclosed", r.stdout + r.stderr)


class LintSkillRealNameTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.skill = Path(self.tmp.name) / "demo-skill"
        self.skill.mkdir()
        (self.skill / "SKILL.md").write_text(
            "---\nname: demo-skill\ndescription: A demo.\nowner: platform\n"
            "version: 1.0.0\nverification: manual\n---\n\nGeneric text.\n"
        )

    def tearDown(self):
        self.tmp.cleanup()

    def lint(self, value: str | None) -> subprocess.CompletedProcess[str]:
        return run(
            ["bash", str(ROOT / "packs/tools/lint-skill.sh"), str(self.skill)],
            ROOT,
            value,
        )

    def test_unset_passes_with_a_note(self):
        r = self.lint(None)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("real-name check did not run", r.stdout)

    def test_set_and_clean_passes_without_the_note(self):
        r = self.lint(FAKE)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertNotIn("did not run", r.stdout)

    def test_set_and_matching_reports_line_number_only(self):
        (self.skill / "notes.md").write_text("one\ntwo\nrun for fakepilot-co ops\n")
        r = self.lint(FAKE)
        self.assertEqual(r.returncode, 1)
        self.assertIn(
            "notes.md: private-identifier: line 3 matches SCRUB_DENYLIST", r.stderr
        )
        self.assertNotIn("ops", r.stderr)

    def test_set_but_unusable_exits_2_without_echoing(self):
        for value in ("# comment only\n", "fake-(unclosed"):
            r = self.lint(value)
            self.assertEqual(r.returncode, 2, value)
            self.assertNotIn("unclosed", r.stdout + r.stderr)


if __name__ == "__main__":
    unittest.main()
