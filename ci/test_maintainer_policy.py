#!/usr/bin/env python3
"""ci/maintainer_policy_lint.py against this checkout, and against broken fixtures."""

from __future__ import annotations

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import maintainer_policy_lint as lint  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _load_real():
    policy_md = lint._read(ROOT, lint.POLICY_MD)
    policy_yml = lint._read(ROOT, lint.POLICY_YML)
    lease = lint._read(ROOT, lint.LEASE_PAGE)
    return policy_md, policy_yml, lease


class RealRepo(unittest.TestCase):
    def test_checkout_is_in_sync(self):
        self.assertEqual(lint.lint(ROOT), [])


class Fixtures(unittest.TestCase):
    def setUp(self):
        self.md, self.yml, self.lease = _load_real()

    def test_missing_heading_fails(self):
        broken = self.md.replace("### `triage`\n", "### Not an id\n", 1)
        findings = lint.lint_texts(broken, self.yml, self.lease)
        self.assertTrue(
            any("missing heading triage" in item for item in findings),
            findings,
        )
        self.assertTrue(
            any("heading is not an id" in item for item in findings),
            findings,
        )

    def test_summary_drift_fails(self):
        broken = self.yml.replace(
            "A maintainer triages issues, including duplicates, missing evidence, and labels from the catalog.",
            "A maintainer triages issues in some other way.",
            1,
        )
        findings = lint.lint_texts(self.md, broken, self.lease)
        self.assertTrue(
            any("triage does not contain its summary" in item for item in findings),
            findings,
        )

    def test_dropped_include_fails(self):
        broken = self.md.replace(
            "- a patch-level dependency bump with no license change\n",
            "",
            1,
        )
        findings = lint.lint_texts(broken, self.yml, self.lease)
        self.assertTrue(
            any("patch-level dependency bump" in item for item in findings),
            findings,
        )

    def test_bad_version_type_fails(self):
        broken = self.yml.replace("version: 3\n", 'version: "3"\n', 1)
        findings = lint.lint_texts(self.md, broken, self.lease)
        self.assertTrue(any("version" in item for item in findings), findings)

    def test_acceptance_cannot_narrow_back(self):
        broken = self.md.replace(
            "without asking the owner",
            "only after the owner accepts it",
        )
        findings = lint.lint_texts(broken, self.yml, self.lease)
        self.assertTrue(
            any("without asking the owner" in item for item in findings),
            findings,
        )

    def test_lease_page_drift_fails(self):
        findings = lint.lint_texts(self.md, self.yml, "a lease with no duration")
        self.assertTrue(any("4 hours" in item for item in findings), findings)

    def test_yellow_gate_drift_fails(self):
        broken = self.yml.replace(
            "gate: software-factory-four-locks\n",
            "gate: owner-approval\n",
            1,
        )
        findings = lint.lint_texts(self.md, broken, self.lease)
        self.assertTrue(any("gate" in item for item in findings), findings)

    def test_unlisted_default_drift_fails(self):
        broken = self.yml.replace("unlisted: yellow\n", "unlisted: red\n", 1)
        findings = lint.lint_texts(self.md, broken, self.lease)
        self.assertTrue(any("unlisted" in item for item in findings), findings)

    def test_red_gate_cannot_revert_to_owner(self):
        broken = self.yml.replace(
            "gate: required-checks-and-up-to-date\n",
            "gate: owner\n",
            1,
        )
        findings = lint.lint_texts(self.md, broken, self.lease)
        self.assertTrue(any("red merge must be" in item for item in findings), findings)

    def test_before_ruleset_delegates_all_tiers_to_app(self):
        broken = self.yml.replace(
            "    green: axle-maintainer-app\n",
            "    green: owner\n",
            1,
        )
        findings = lint.lint_texts(self.md, broken, self.lease)
        self.assertTrue(any("beforeMainRuleset" in item for item in findings), findings)

    def test_autonomous_merge_limits_cannot_drop(self):
        broken = self.md.replace(lint.RED_LIMITS, "The bot may do anything.")
        findings = lint.lint_texts(broken, self.yml, self.lease)
        self.assertTrue(
            any("approval, tag, settings" in item for item in findings),
            findings,
        )

    def test_old_every_colour_wording_fails(self):
        broken = (
            self.md + "\nUntil a main ruleset exists, the owner merges every colour.\n"
        )
        findings = lint.lint_texts(broken, self.yml, self.lease)
        self.assertTrue(
            any("merges every colour" in item for item in findings), findings
        )

    def test_fleet_read_isolation_missing_from_both_fails(self):
        yml_lines = self.yml.splitlines(keepends=True)
        broken_yml = []
        skip = 0
        for line in yml_lines:
            if line.strip() == "- id: fleet-read-isolation":
                skip = 2
                continue
            if skip:
                skip -= 1
                continue
            broken_yml.append(line)
        broken_md = self.md.split("### `fleet-read-isolation`\n", 1)[0]
        if "\n## Escalation\n" in self.md:
            broken_md += "## Escalation\n" + self.md.split("## Escalation\n", 1)[1]
        findings = lint.lint_texts(broken_md, "".join(broken_yml), self.lease)
        self.assertTrue(
            any(
                "missing security rule fleet-read-isolation" in item
                for item in findings
            ),
            findings,
        )
        self.assertTrue(
            any("missing heading fleet-read-isolation" in item for item in findings),
            findings,
        )

    def test_fleet_read_isolation_wrong_yaml_section_fails(self):
        broken_yml = self.yml.replace(
            "  - id: fleet-read-isolation\n    section: security\n",
            "  - id: fleet-read-isolation\n    section: coordination\n",
            1,
        )
        findings = lint.lint_texts(self.md, broken_yml, self.lease)
        self.assertTrue(
            any(
                "fleet-read-isolation must be in section security" in item
                for item in findings
            ),
            findings,
        )

    def test_fleet_read_isolation_wrong_md_section_fails(self):
        before, rest = self.md.split("### `fleet-read-isolation`\n", 1)
        section_body, after = rest.split("\n## Escalation\n", 1)
        moved_block = f"### `fleet-read-isolation`\n{section_body}\n\n"
        without = before + "## Escalation\n" + after
        broken_md = without.replace("## Security\n", moved_block + "## Security\n", 1)
        findings = lint.lint_texts(broken_md, self.yml, self.lease)
        self.assertTrue(
            any(
                "fleet-read-isolation must be under Security" in item
                for item in findings
            ),
            findings,
        )

    def test_fleet_read_isolation_write_app_forbid_cannot_drop(self):
        broken_md = self.md.replace(
            "must never be installed on a fleet repository",
            "may also be installed on a fleet repository",
            1,
        )
        findings = lint.lint_texts(broken_md, self.yml, self.lease)
        self.assertTrue(
            any(
                "must never be installed on a fleet repository" in item
                for item in findings
            ),
            findings,
        )

    def test_fleet_read_isolation_customer_fleet_forbid_cannot_drop(self):
        broken_md = self.md.replace(
            "never on customer fleet repositories",
            "or on customer fleet repositories",
            1,
        )
        findings = lint.lint_texts(broken_md, self.yml, self.lease)
        self.assertTrue(
            any("never on customer fleet repositories" in item for item in findings),
            findings,
        )

    def test_fleet_read_isolation_summary_forbids_customer_fleets(self):
        broken_yml = self.yml.replace(
            "never customer fleets",
            "including customer fleets",
            1,
        )
        broken_md = self.md.replace(
            "never customer fleets",
            "including customer fleets",
            1,
        )
        findings = lint.lint_texts(broken_md, broken_yml, self.lease)
        self.assertTrue(
            any("never customer fleets" in item for item in findings),
            findings,
        )

    def test_separate_apps_must_reference_fleet_read_isolation(self):
        before, rest = self.md.split("### `separate-apps`\n", 1)
        sep_body, after = rest.split("\n## Security\n", 1)
        broken_md = (
            before
            + "### `separate-apps`\n"
            + sep_body.replace("fleet-read-isolation", "separate-apps")
            + "\n## Security\n"
            + after
        )
        findings = lint.lint_texts(broken_md, self.yml, self.lease)
        self.assertTrue(
            any(
                "separate-apps must reference fleet-read-isolation" in item
                for item in findings
            ),
            findings,
        )

    def test_testbed_verify_write_authority_cannot_widen(self):
        broken_yml = self.yml.replace(
            "Only the testbed Hub Admin Agent holds write authority",
            "The Maintenance Spoke and internal trusted maintainers hold write authority",
            1,
        )
        findings = lint.lint_texts(self.md, broken_yml, self.lease)
        self.assertTrue(
            any("testbed-verify summary lacks" in item for item in findings),
            findings,
        )

    def test_testbed_verify_requires_hub_admin_lane_phrases(self):
        broken_md = self.md.replace(
            "do not hold write Testbed MCP tokens",
            "hold write Testbed MCP tokens",
            1,
        )
        findings = lint.lint_texts(broken_md, self.yml, self.lease)
        self.assertTrue(
            any(
                "testbed-verify lacks 'do not hold write Testbed MCP tokens'" in item
                for item in findings
            ),
            findings,
        )

    def test_verify_labels_required_in_catalog(self):
        labels = lint._read(ROOT, lint.LABELS_YML)
        findings = lint.lint_texts(
            self.md,
            self.yml,
            self.lease,
            labels.replace('name: "verify:testbed"', 'name: "verify:missing"', 1),
            lint._read(ROOT, lint.PLAN_PAGE)
            if os.path.isfile(os.path.join(ROOT, lint.PLAN_PAGE))
            else "Phase 1 Phase 5 verify:testbed Validation Spec",
            lint._read(ROOT, lint.MAINTAINERS_README),
            lint._read(ROOT, lint.DOCS_README),
        )
        self.assertTrue(
            any("missing label verify:testbed" in item for item in findings),
            findings,
        )

    def test_verify_labels_commented_out_fails(self):
        labels = lint._read(ROOT, lint.LABELS_YML)
        broken_labels = labels.replace(
            '- name: "verify:testbed"',
            '# - name: "verify:testbed"',
            1,
        )
        findings = lint.lint_texts(
            self.md,
            self.yml,
            self.lease,
            broken_labels,
            lint._read(ROOT, lint.PLAN_PAGE),
            lint._read(ROOT, lint.MAINTAINERS_README),
            lint._read(ROOT, lint.DOCS_README),
        )
        self.assertTrue(
            any("missing label verify:testbed" in item for item in findings),
            findings,
        )

    def test_verify_labels_single_quoted_passes(self):
        labels = lint._read(ROOT, lint.LABELS_YML)
        single_quoted = labels.replace(
            'name: "verify:testbed"',
            "name: 'verify:testbed'",
            1,
        )
        findings = lint.lint_texts(
            self.md,
            self.yml,
            self.lease,
            single_quoted,
            lint._read(ROOT, lint.PLAN_PAGE),
            lint._read(ROOT, lint.MAINTAINERS_README),
            lint._read(ROOT, lint.DOCS_README),
        )
        self.assertEqual(findings, [])

    def test_testbed_lanes_missing_from_both_fails(self):
        yml_lines = self.yml.splitlines(keepends=True)
        broken_yml = []
        skip = 0
        for line in yml_lines:
            if line.strip() == "- id: testbed-lanes":
                skip = 2
                continue
            if skip:
                skip -= 1
                continue
            broken_yml.append(line)
        before, rest = self.md.split("### `testbed-lanes`\n", 1)
        after = rest.split("\n## Security\n", 1)[1]
        broken_md = before + "## Security\n" + after
        findings = lint.lint_texts(broken_md, "".join(broken_yml), self.lease)
        self.assertTrue(
            any("missing rule testbed-lanes" in item for item in findings),
            findings,
        )
        self.assertTrue(
            any("missing heading testbed-lanes" in item for item in findings),
            findings,
        )

    def test_testbed_lanes_wrong_section_fails(self):
        broken_yml = self.yml.replace(
            "  - id: testbed-lanes\n    section: coordination\n",
            "  - id: testbed-lanes\n    section: security\n",
            1,
        )
        yml_findings = lint.lint_texts(self.md, broken_yml, self.lease)
        self.assertTrue(
            any(
                "testbed-lanes must be in section coordination" in item
                for item in yml_findings
            ),
            yml_findings,
        )

        before, rest = self.md.split("### `testbed-lanes`\n", 1)
        section_body, after = rest.split("\n## Security\n", 1)
        moved_block = f"### `testbed-lanes`\n{section_body}\n"
        broken_md = before + "## Security\n\n" + moved_block + after
        md_findings = lint.lint_texts(broken_md, self.yml, self.lease)
        self.assertTrue(
            any(
                "testbed-lanes must be under Coordination" in item
                for item in md_findings
            ),
            md_findings,
        )

    def test_missing_plan_page_fails_when_labels_provided(self):
        labels = lint._read(ROOT, lint.LABELS_YML)
        findings = lint.lint_texts(
            self.md,
            self.yml,
            self.lease,
            labels_yml=labels,
            plan_page=None,
        )
        self.assertTrue(
            any(f"{lint.PLAN_PAGE}: missing" in item for item in findings),
            findings,
        )

    def test_plan_must_be_linked_from_readmes(self):
        findings = lint.lint_texts(
            self.md,
            self.yml,
            self.lease,
            lint._read(ROOT, lint.LABELS_YML),
            "Phase 1 Phase 5 verify:testbed Validation Spec",
            "index without the plan",
            "docs index without the plan",
        )
        self.assertTrue(
            any(
                "must link testbed-hub-verification-plan.md" in item
                for item in findings
            ),
            findings,
        )

    def test_v3_rules_exist_and_drift_fails(self):
        for rule_id, summary_snippet in (
            ("design-and-tradeoffs", "design trade-offs"),
            ("research-funnel", "research-proposal briefs"),
            ("merge-pacing", "6 minutes apart across all bots"),
            ("partner-telemetry-isolation", "telemetry-only allowlist"),
            ("testbed-lanes", "queues verify:testbed"),
        ):
            self.assertIn(rule_id, self.yml)
            self.assertIn(f"### `{rule_id}`", self.md)
            broken = self.md.replace(summary_snippet, "removed summary text", 1)
            findings = lint.lint_texts(broken, self.yml, self.lease)
            self.assertTrue(
                any(
                    f"{rule_id} does not contain its summary" in item
                    for item in findings
                ),
                findings,
            )

    def test_testbed_skill_retain_verify_testbed_on_pass_or_fail_fails(self):
        coord = lint._read(ROOT, lint.COORDINATION_PROTOCOL)
        skill = lint._read(ROOT, lint.TESTBED_SKILL)
        broken_pass = skill.replace(
            "- **`PASS`:** removes `verify:testbed` and `verify:failed`.",
            "- **`PASS`:** retain `verify:testbed` and remove `verify:failed`.",
            1,
        )
        pass_findings = lint.lint_texts(
            self.md,
            self.yml,
            self.lease,
            coordination_protocol=coord,
            testbed_skill=broken_pass,
        )
        self.assertTrue(
            any(lint.TESTBED_SKILL in item for item in pass_findings),
            pass_findings,
        )

        broken_fail = skill.replace(
            "removes `verify:testbed` and `awaiting:reporter`",
            "retains `verify:testbed` and removes `awaiting:reporter`",
            1,
        )
        fail_findings = lint.lint_texts(
            self.md,
            self.yml,
            self.lease,
            coordination_protocol=coord,
            testbed_skill=broken_fail,
        )
        self.assertTrue(
            any(lint.TESTBED_SKILL in item for item in fail_findings),
            fail_findings,
        )

    def test_coordination_protocol_label_table_and_refs_drift_fails(self):
        coord = lint._read(ROOT, lint.COORDINATION_PROTOCOL)
        skill = lint._read(ROOT, lint.TESTBED_SKILL)

        broken_pass = coord.replace(
            "| `hub-verify: PASS` | Remove `verify:testbed` and `verify:failed`. |",
            "| `hub-verify: PASS` | Leave `verify:testbed` in place. |",
            1,
        )
        pass_findings = lint.lint_texts(
            self.md,
            self.yml,
            self.lease,
            coordination_protocol=broken_pass,
            testbed_skill=skill,
        )
        self.assertTrue(
            any(
                lint.COORDINATION_PROTOCOL in item and "PASS" in item
                for item in pass_findings
            ),
            pass_findings,
        )

        broken_fail = coord.replace(
            "| `hub-verify: FAIL` | Add `verify:failed` and `awaiting:maintainer` (remove `awaiting:reporter` if present). Remove `verify:testbed`. |",
            "| `hub-verify: FAIL` | Add `verify:failed`. Leave `verify:testbed` in place. |",
            1,
        )
        fail_findings = lint.lint_texts(
            self.md,
            self.yml,
            self.lease,
            coordination_protocol=broken_fail,
            testbed_skill=skill,
        )
        self.assertTrue(
            any(
                lint.COORDINATION_PROTOCOL in item and "FAIL" in item
                for item in fail_findings
            ),
            fail_findings,
        )

        broken_refs = coord.replace("Refs #", "Link #")
        refs_findings = lint.lint_texts(
            self.md,
            self.yml,
            self.lease,
            coordination_protocol=broken_refs,
            testbed_skill=skill,
        )
        self.assertTrue(
            any(
                lint.COORDINATION_PROTOCOL in item and "Refs #" in item
                for item in refs_findings
            ),
            refs_findings,
        )


if __name__ == "__main__":
    unittest.main()
