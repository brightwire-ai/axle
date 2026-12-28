"""Unit tests for hub_admin_kit_lint.py: python3 -m unittest discover -s ci -p 'test_hub_admin_kit_lint.py'."""

from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import hub_admin_kit_lint as lint  # noqa: E402

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

GOOD = """---
name: sample
version: 0.1.0
schema: hub-admin-routine.v1
trigger: cron
schedule: policy.hours.day_start
timezone: policy.hours.timezone
required_mcp_tools: [docs_read]
harness_execution:
  forbidden: [hub-openclaw-gateway]
escalation:
  report_channel: policy.channels.ops
---

# Sample
"""


class Fixture(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        os.makedirs(os.path.join(self.root, "docs/routines/schema"))
        os.makedirs(os.path.join(self.root, "docs/routines/hub-admin"))
        os.makedirs(os.path.join(self.root, "docs/skills/hub-admin/sample"))
        os.makedirs(os.path.join(self.root, "ci"))
        shutil.copy(
            os.path.join(REPO, lint.ROUTINE_SCHEMA),
            os.path.join(self.root, lint.ROUTINE_SCHEMA),
        )

    def tearDown(self):
        shutil.rmtree(self.root)

    def write(self, rel, text):
        with open(os.path.join(self.root, rel), "w", encoding="utf-8") as fh:
            fh.write(text)


class RoutineTests(Fixture):
    def test_valid_routine_passes(self):
        self.write("docs/routines/hub-admin/sample.md", GOOD)
        findings, n = lint.check_routines(self.root)
        self.assertEqual((findings, n), ([], 1))

    def test_missing_required_field_fails(self):
        self.write(
            "docs/routines/hub-admin/sample.md",
            GOOD.replace("required_mcp_tools: [docs_read]\n", ""),
        )
        findings, _ = lint.check_routines(self.root)
        self.assertTrue(any("required_mcp_tools" in f for f in findings), findings)

    def test_cron_without_schedule_fails(self):
        self.write(
            "docs/routines/hub-admin/sample.md",
            GOOD.replace("schedule: policy.hours.day_start\n", ""),
        )
        findings, _ = lint.check_routines(self.root)
        self.assertTrue(any("schedule" in f for f in findings), findings)

    def test_gateway_must_be_forbidden(self):
        self.write(
            "docs/routines/hub-admin/sample.md",
            GOOD.replace("[hub-openclaw-gateway]", "[other]"),
        )
        findings, _ = lint.check_routines(self.root)
        self.assertTrue(findings)

    def test_unknown_key_fails(self):
        self.write(
            "docs/routines/hub-admin/sample.md",
            GOOD.replace("trigger: cron\n", "trigger: cron\nshedule: x\n"),
        )
        findings, _ = lint.check_routines(self.root)
        self.assertTrue(any("shedule" in f for f in findings), findings)

    def test_name_must_match_file(self):
        self.write("docs/routines/hub-admin/other.md", GOOD)
        findings, _ = lint.check_routines(self.root)
        self.assertTrue(any("file name" in f for f in findings), findings)

    def test_no_front_matter_fails(self):
        self.write("docs/routines/hub-admin/sample.md", "# Sample\n")
        findings, _ = lint.check_routines(self.root)
        self.assertTrue(any("no front matter" in f for f in findings), findings)


class WordingTests(Fixture):
    def test_example_section_is_exempt(self):
        text = "# Skill\n\nUse policy.channels.ops.\n\n## Example\n\nOn the first hub this is hub-ops.\n\n## Do not\n\nok\n"
        self.assertEqual(lint.wording_hits(text), [])

    def test_hit_after_example_section_counts(self):
        text = "## Example\n\nhub-ops\n\n## Steps\n\npost in hub-ops\n"
        self.assertEqual(lint.wording_hits(text), [(7, "hub-ops")])

    def test_new_file_must_be_clean(self):
        self.write(
            "docs/skills/hub-admin/sample/SKILL.md",
            "Run it in /Users/someone/workspace.\n",
        )
        findings, _, _ = lint.check_wording(self.root)
        self.assertEqual(len(findings), 1)
        self.assertIn("/Users/", findings[0])

    def test_baseline_ratchet(self):
        self.write("docs/skills/hub-admin/sample/SKILL.md", "mac-studio\nmac-studio\n")
        with open(
            os.path.join(self.root, lint.WORDING_BASELINE), "w", encoding="utf-8"
        ) as fh:
            json.dump({"files": {"docs/skills/hub-admin/sample/SKILL.md": 2}}, fh)
        findings, notes, _ = lint.check_wording(self.root)
        self.assertEqual((findings, notes), ([], []))
        self.write(
            "docs/skills/hub-admin/sample/SKILL.md", "mac-studio\nmac-studio\ncarlos\n"
        )
        findings, _, _ = lint.check_wording(self.root)
        self.assertEqual(len(findings), 3)
        self.write("docs/skills/hub-admin/sample/SKILL.md", "mac-studio\n")
        findings, notes, _ = lint.check_wording(self.root)
        self.assertEqual(findings, [])
        self.assertEqual(len(notes), 1)


class RepoTest(unittest.TestCase):
    def test_repository_passes(self):
        self.assertEqual(lint.main(["--root", REPO]), 0)


if __name__ == "__main__":
    unittest.main()
