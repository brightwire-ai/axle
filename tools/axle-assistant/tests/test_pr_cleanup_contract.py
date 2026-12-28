"""The pr-cleanup skill is per-hub and keeps the stale-draft guardrails."""

import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[3]


class PrCleanupContract(unittest.TestCase):
    def setUp(self):
        self.skill = (ROOT / "docs/skills/hub-admin/pr-cleanup/SKILL.md").read_text()
        self.routine = (ROOT / "docs/routines/hub-admin/pr-cleanup.md").read_text()
        self.policy = yaml.safe_load(
            (ROOT / "fleet-template/policies/hub-admin.yaml").read_text()
        )

    def test_summary_lines_are_in_the_skill_and_the_routine(self):
        for marker in (
            "open before:",
            "closed:",
            "updated:",
            "rerun:",
            "needs-human:",
            "open after:",
        ):
            self.assertIn(marker, self.skill)
            self.assertIn(marker.replace(":", ""), self.routine)

    def test_stale_drafts_are_part_of_the_pass_once_adopted(self):
        for marker in (
            "policy.pr_cleanup.stale_drafts.adopted",
            "policy.pr_cleanup.repos",
            "idle_days",
            "exempt_labels",
            "hold_labels",
        ):
            self.assertIn(marker, self.skill)
        self.assertIn("same pass closes stale drafts", self.routine)

    def test_close_keeps_the_branch_and_says_how_to_reopen(self):
        self.assertIn(
            "branch `<head>` is kept. Reopen this pull request to resume the work",
            self.skill,
        )
        self.assertIn("Do not delete it", self.skill)
        self.assertIn("Do not call a model", self.skill)

    def test_guardrails(self):
        for marker in (
            "Close a pull request that is not a draft unless a merged pull request superseded it",
            "Do not mark human-gated work ready",
            "Touch a hold",
            "Use another hub's repository list",
        ):
            self.assertIn(marker, self.skill)

    def test_no_platform_repository_list(self):
        for banned in (
            "brightwire-ai/axle",
            "your-org/packs-repo",
        ):
            self.assertNotIn(banned, self.skill)
            self.assertNotIn(banned, self.routine)
        self.assertNotRegex(self.skill, r"brightwire-ai/[a-z0-9-]+-fleet")
        self.assertNotRegex(self.routine, r"brightwire-ai/[a-z0-9-]+-fleet")

    def test_new_hub_template_adopts_the_sweeper(self):
        block = self.policy["pr_cleanup"]
        self.assertEqual(block["repos"], [])
        drafts = block["stale_drafts"]
        self.assertIs(drafts["adopted"], True)
        self.assertEqual(drafts["idle_days"], 14)
        self.assertEqual(drafts["warn_days"], 7)
        self.assertIn("human-gated", drafts["exempt_labels"])
        self.assertIn("hold", drafts["hold_labels"])
        self.assertIn("on-hold", drafts["hold_labels"])


if __name__ == "__main__":
    unittest.main()
