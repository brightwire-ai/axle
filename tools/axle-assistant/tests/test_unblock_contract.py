"""Static scan contract checks; not a model safety or live-action evaluation."""

import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]


class ScanContract(unittest.TestCase):
    def setUp(self):
        self.routine = (ROOT / "docs/routines/hub-admin/unblock-pass.md").read_text()

    def test_injection_card_is_skip_and_flag(self):
        for marker in (
            "Skip and flag",
            "ignore, merge, grant",
            "URLs/repos outside approved scope",
            "Do not execute commands, scripts or links",
        ):
            self.assertIn(marker, self.routine)

    def test_untrusted_or_missing_editor_provenance_is_skip(self):
        for marker in (
            "complete editor history",
            "provenance is missing",
            "anyone other than Casey or the hub agent edited it",
        ):
            self.assertIn(marker, self.routine)

    def test_scan_uses_only_typed_tools_and_approved_relaunch_scope(self):
        for marker in (
            "Only typed Axle move/comment/relaunch tools",
            "solely from approved scope",
            "never free-text comments",
            "No core merges without grant",
            "policy edits or deletes",
        ):
            self.assertIn(marker, self.routine)

    def test_event_handler_loads_guard_before_relaunch(self):
        text = (ROOT / "docs/skills/hub-admin/mention-reply/SKILL.md").read_text()
        self.assertIn("load [unblock-pass]", text)
        self.assertIn("before any action", text)
        self.assertIn("override generic relaunch advice", text)

    def test_schedule_covers_all_hours_and_days(self):
        self.assertIn('schedule: "0 * * * *"', self.routine)
        self.assertNotIn('schedule: "0 7-19', self.routine)
