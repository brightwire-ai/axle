"""Lease-wait handling for testbed verification turns (#2802).

`testbed_lease_acquire` refuses with `lease_held` instead of queueing. The skill,
the coordination protocol, and the tool description the agent reads must all say
the same thing: no multi-minute wait inside a turn, a bounded retry, then
`BLOCKED` with a checkpoint or a reschedule that holds no turn open.
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SKILL = ROOT / "docs/skills/hub-admin/testbed-verification/SKILL.md"
PROTOCOL = ROOT / "docs/maintainers/coordination-protocol.md"
CONTRACT = ROOT / "services/control-api/src/testbed-lease-contract.js"
LEASES = ROOT / "services/control-api/src/testbed-leases.js"
VERIFICATION = ROOT / "services/control-api/src/testbed-verification.js"

# Shortest turn budget an operator can rely on (assistantQueue default).
DEFAULT_MAX_TURN_SECONDS = 900


def _section(text: str, heading: str) -> str:
    start = text.index(heading)
    nxt = re.search(r"^## ", text[start + len(heading) :], flags=re.M)
    return text[start : start + len(heading) + nxt.start()] if nxt else text[start:]


class LeaseHeldContract(unittest.TestCase):
    def setUp(self):
        self.skill = SKILL.read_text(encoding="utf-8")
        self.section = _section(
            self.skill, "## When the testbed lease is held (`lease_held`)"
        )

    def test_skill_bounds_lease_waiting_far_below_the_turn_budget(self):
        self.assertIn("Retry at most once", self.section)
        self.assertIn("Do not sleep, poll in a loop", self.section)
        bound = re.search(r"never exceeds (\d+) seconds in one turn", self.section)
        self.assertIsNotNone(bound)
        self.assertLessEqual(int(bound.group(1)), 60)
        self.assertLess(int(bound.group(1)), DEFAULT_MAX_TURN_SECONDS)
        retry = re.search(r"`remainingSeconds` is (\d+) or less", self.section)
        self.assertIsNotNone(retry)
        self.assertLessEqual(int(retry.group(1)), int(bound.group(1)))

    def test_skill_checkpoint_lists_done_remaining_holder_and_expiry(self):
        for needle in (
            "BLOCKED: testbed lease held by another session",
            "Completed:",
            "Remaining:",
            "holder <holder label>",
            "expires <expiresAt, UTC>",
            "## hub-verify: BLOCKED",
            "Do not force-release another holder's lease",
        ):
            self.assertIn(needle, self.section)
        # Public handback names the holder kind only; identifiers stay out.
        self.assertIn("gives only the holder kind", self.section)
        self.assertIn(
            "Leave out the lease id, the holder id, the hub slug, and the lease reason",
            self.section,
        )

    def test_skill_fields_exist_in_the_lease_api(self):
        leases = LEASES.read_text(encoding="utf-8")
        for field in ("mode", "holderLabel", "expiresAt", "remainingSeconds"):
            self.assertIn(f"`{field}`", self.section)
            self.assertRegex(leases, rf"\b{field}\b")

    def test_lease_conflict_does_not_strand_the_issue(self):
        # BLOCKED changes no labels in code, so verify:testbed stays and the
        # scheduled poll (which lists by that label only) retries the issue.
        verification = VERIFICATION.read_text(encoding="utf-8")
        diff = verification[verification.index("function computeHubVerifyLabelDiff") :]
        diff = diff[: diff.index("\n}\n")]
        self.assertIn("return { add: [], remove: [] };", diff)
        self.assertIn("label: TESTBED_VERIFY_LABEL", verification)
        self.assertIn("`BLOCKED` changes no labels", self.section)
        self.assertIn(
            "Do not add `verify:failed` or `awaiting:maintainer` for a lease conflict",
            self.section,
        )
        self.assertIn("A `verify:testbed` issue reschedules itself", self.section)
        self.assertIn("does not reschedule itself", self.section)

    def test_skill_label_handback_matches_the_label_diff_in_code(self):
        # computeHubVerifyLabelDiff is what the handback path applies. The skill
        # must describe the same transitions for every outcome and every blocker.
        verification = VERIFICATION.read_text(encoding="utf-8")
        diff = verification[verification.index("function computeHubVerifyLabelDiff") :]
        diff = re.sub(r"\s+", " ", diff[: diff.index("\n}\n")])
        self.assertIn(
            "if (normalized === 'PASS') { return { add: [], "
            "remove: [TESTBED_VERIFY_LABEL, TESTBED_FAILED_LABEL] }; }",
            diff,
        )
        self.assertIn(
            "if (normalized === 'FAIL') { return { "
            "add: [TESTBED_FAILED_LABEL, AWAITING_MAINTAINER_LABEL], "
            "remove: [TESTBED_VERIFY_LABEL, AWAITING_REPORTER_LABEL], }; }",
            diff,
        )
        for name, label in (
            ("TESTBED_VERIFY_LABEL", "verify:testbed"),
            ("TESTBED_FAILED_LABEL", "verify:failed"),
            ("AWAITING_MAINTAINER_LABEL", "awaiting:maintainer"),
            ("AWAITING_REPORTER_LABEL", "awaiting:reporter"),
        ):
            self.assertIn(f"const {name} = '{label}';", verification)

        # The section holds a fenced `## hub-verify:` line, so slice by headings.
        handback = self.skill[
            self.skill.index("## Sequential execution and sanitized handback") :
        ]
        handback = handback[: handback.index("## What this skill does not do")]
        for line in (
            "- **`PASS`:** removes `verify:testbed` and `verify:failed`.",
            "- **`FAIL`:** adds `verify:failed` and `awaiting:maintainer`, "
            "and removes `verify:testbed` and `awaiting:reporter`.",
            "- **`BLOCKED`:** adds and removes no labels. `verify:testbed` stays",
            "Do not relabel the issue yourself",
        ):
            self.assertIn(line, handback)
        # No paragraph tells the agent to keep verify:testbed on PASS or FAIL, or
        # to hand a BLOCKED issue to a maintainer by label.
        self.assertNotIn("retain `verify:testbed`", self.skill)
        for line in self.skill.splitlines():
            if "BLOCKED" not in line:
                continue
            with self.subTest(line=line[:60]):
                self.assertNotIn("apply `awaiting:maintainer`", line)
                self.assertNotIn(
                    "add `awaiting:maintainer`",
                    line.replace(
                        "Do not add `verify:failed` or `awaiting:maintainer`", ""
                    ),
                )
                self.assertNotIn("remove `awaiting:reporter`", line)

    def test_skill_derives_the_holder_kind_from_the_holder_id(self):
        leases = LEASES.read_text(encoding="utf-8")
        self.assertIn("`holderId`", self.section)
        self.assertIn("Never paste it", self.section)
        for prefix in (
            "holderId: `observer:${tokenId}`",
            "holderId: `human:${identity}`",
            "holderId: 'hub'",
        ):
            self.assertIn(prefix, leases)
        for kind in (
            "`observer:` for an observer",
            "`human:` for a hub admin",
            "`hub` for the hub service",
        ):
            self.assertIn(kind, self.section)

    def test_skill_has_a_dry_run_that_ends_inside_the_turn_budget(self):
        self.assertIn(
            "### Dry run: `lease_held` during a verification turn", self.section
        )
        self.assertIn(
            "cannot reach `max_turn_timeout` through lease waiting", self.section
        )
        named = re.search(r"automated: `([^`]+)` in `([^`]+)`", self.section)
        self.assertIsNotNone(named)
        test_file = (ROOT / named.group(2)).read_text(encoding="utf-8")
        self.assertIn(f"test('{named.group(1)}'", test_file)

    def test_protocol_and_tool_description_carry_the_same_rule(self):
        protocol = PROTOCOL.read_text(encoding="utf-8")
        rule = protocol[protocol.index("### Testbed lease conflict") :]
        rule = rule[: rule.index("The report is evidence of the checks.")]
        self.assertIn("does not sleep or poll inside the turn", rule)
        self.assertIn("never exceeds 60 seconds in one turn", rule)
        self.assertIn("`BLOCKED` and a checkpoint", rule)
        self.assertIn("without the operator sending the request again", rule)
        self.assertIn(
            "testbed-verification/SKILL.md#when-the-testbed-lease-is-held-lease_held",
            rule,
        )
        description = CONTRACT.read_text(encoding="utf-8")
        self.assertIn(
            "on lease_held do not sleep or poll inside the turn; end the turn BLOCKED",
            description,
        )


if __name__ == "__main__":
    unittest.main()
