"""The merge-own-prs skill implements the policy-bounded HK-D2 procedure."""

from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[3]
CI_DIR = ROOT / "ci"
if str(CI_DIR) not in sys.path:
    sys.path.insert(0, str(CI_DIR))

import hub_admin_kit_lint  # noqa: E402
import lint_report  # noqa: E402

SKILL_PATH = ROOT / "docs/skills/hub-admin/merge-own-prs/SKILL.md"
README_PATH = ROOT / "docs/skills/hub-admin/README.md"
REPO_EDITS_PATH = ROOT / "docs/skills/hub-admin/repo-edits/SKILL.md"
PR_CLEANUP_PATH = ROOT / "docs/skills/hub-admin/pr-cleanup/SKILL.md"
TEMPLATE_POLICY_PATH = ROOT / "fleet-template/policies/hub-admin.yaml"
CI_WORKFLOW_PATH = ROOT / ".github/workflows/ci.yml"


def _parse_front_matter(text: str) -> dict:
    assert text.startswith("---\n"), "skill must start with YAML front matter"
    end = text.find("\n---\n", 4)
    assert end > 0, "front matter must be closed with ---"
    data = yaml.safe_load(text[4:end])
    assert isinstance(data, dict), "front matter must be a mapping"
    return data


class MergeOwnPrsContract(unittest.TestCase):
    def setUp(self):
        self.assertTrue(SKILL_PATH.is_file(), f"missing {SKILL_PATH}")
        self.skill = SKILL_PATH.read_text(encoding="utf-8")
        self.readme = README_PATH.read_text(encoding="utf-8")
        self.repo_edits = REPO_EDITS_PATH.read_text(encoding="utf-8")
        self.pr_cleanup = PR_CLEANUP_PATH.read_text(encoding="utf-8")
        self.policy = yaml.safe_load(TEMPLATE_POLICY_PATH.read_text(encoding="utf-8"))

    def test_front_matter_is_valid(self):
        fm = _parse_front_matter(self.skill)
        self.assertEqual(fm.get("name"), "merge-own-prs")
        self.assertTrue(isinstance(fm.get("version"), str) and fm["version"])
        desc = fm.get("description", "")
        self.assertIn("policy.merge", desc)
        self.assertIn("class core", desc)
        self.assertIn("axle", desc)

    def test_policy_bounded_hk_d2_guardrails(self):
        for marker in (
            "docs/skills/hub-admin/merge-own-prs/SKILL.md",
            "operator_policy",
            "policy.merge",
            "auto_when_green_own",
            "auto_when_green",
            "repos_pull_merge",
            "repos_pull_ready",
            "repos_pull_update_branch",
            "policies/hub-admin.yaml",
            "HK-D2",
            "changes requested",
            "failed or pending required checks",
            "never widens",
        ):
            self.assertIn(marker, self.skill, f"missing marker {marker!r}")

    def test_platform_repo_and_core_stay_unmergeable(self):
        self.assertRegex(
            self.skill,
            re.compile(r"Never merge\. Hub admin only", re.IGNORECASE),
        )
        self.assertRegex(
            self.skill,
            re.compile(
                r"Never merge from a hub agent or hub-admin assistant", re.IGNORECASE
            ),
        )
        self.assertIn("policy is `ask`", self.skill)

    def test_no_tenant_or_installation_identifiers(self):
        self.assertEqual(
            hub_admin_kit_lint.wording_hits(self.skill),
            [],
            f"unexpected installation wording in {SKILL_PATH}",
        )
        pattern = lint_report.layering_pattern(
            CI_WORKFLOW_PATH.read_text(encoding="utf-8")
        )
        self.assertIsNone(
            re.search(pattern, self.skill, re.IGNORECASE),
            f"unexpected layering identifier in {SKILL_PATH}",
        )
        self.assertIn("example-org/example-fleet", self.skill)

    def test_indexed_in_readme_and_cross_linked(self):
        self.assertIn("docs/skills/hub-admin/merge-own-prs/SKILL.md", self.readme)
        self.assertIn("`docs/skills/hub-admin/merge-own-prs`", self.readme)
        self.assertIn("[merge-own-prs](./merge-own-prs/SKILL.md)", self.readme)
        self.assertIn("../merge-own-prs/SKILL.md", self.repo_edits)
        self.assertIn("../merge-own-prs/SKILL.md", self.pr_cleanup)

    def test_relative_links_resolve(self):
        links = re.findall(r"\]\(([^)\s]+)\)", self.skill)
        self.assertTrue(links, "skill should link related skills")
        for target in links:
            if target.startswith(("http://", "https://", "#")):
                continue
            path_part = target.split("#", 1)[0]
            resolved = (SKILL_PATH.parent / path_part).resolve()
            self.assertTrue(
                resolved.exists(), f"broken relative link {target!r} -> {resolved}"
            )

    def test_fleet_template_keeps_class_b_ask_default(self):
        self.assertEqual(self.policy["merge"]["class_b"], "ask")
        self.assertEqual(self.policy["merge"]["core"], "ask")


if __name__ == "__main__":
    unittest.main()
