"""Unit tests for ci/hub_admin_policy_guard.py."""

from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import hub_admin_policy_guard as guard  # noqa: E402

FLEET = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


class GuardTests(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        os.makedirs(os.path.join(self.root, "policies"))
        with open(os.path.join(FLEET, guard.POLICY), encoding="utf-8") as fh:
            self.good = fh.read()

    def tearDown(self):
        shutil.rmtree(self.root)

    def run_with(self, text):
        with open(os.path.join(self.root, guard.POLICY), "w", encoding="utf-8") as fh:
            fh.write(text)
        return guard.check(self.root)

    def test_template_policy_is_valid(self):
        self.assertEqual(guard.check(FLEET), [])

    def test_missing_file_passes(self):
        self.assertEqual(guard.check(self.root), [])

    def test_unknown_top_level_key_fails(self):
        errors = self.run_with(self.good + "surprise: true\n")
        self.assertTrue(any("unknown key surprise" in e for e in errors), errors)

    def test_unknown_nested_key_fails(self):
        errors = self.run_with(
            self.good.replace(
                "  class_a: auto_when_green\n",
                "  class_a: auto_when_green\n  class_c: ask\n",
            )
        )
        self.assertTrue(any("unknown key class_c" in e for e in errors), errors)

    def test_core_rejects_unknown_mode(self):
        errors = self.run_with(self.good.replace("  core: ask\n", "  core: always\n"))
        self.assertTrue(any("merge.core" in e for e in errors), errors)

    def test_unquoted_clock_fails(self):
        errors = self.run_with(
            self.good.replace('day_start: "05:00"', "day_start: 5:30")
        )
        self.assertTrue(any("hours.day_start" in e for e in errors), errors)

    def test_missing_required_fails(self):
        text = "".join(
            line
            for line in self.good.splitlines(keepends=True)
            if not line.startswith("  hub_admin:")
        )
        errors = self.run_with(text)
        self.assertTrue(any("hub_admin is required" in e for e in errors), errors)

    def test_bad_routine_name_in_caps_fails(self):
        errors = self.run_with(
            self.good.replace(
                "    pr-cleanup: {usd_per_run: 1.0}",
                "    PR_Cleanup: {usd_per_run: 1.0}",
            )
        )
        self.assertTrue(any("(name)" in e for e in errors), errors)

    def test_duplicate_key_fails(self):
        errors = self.run_with(self.good + "schema: hub-admin-policy.v1\n")
        self.assertTrue(any("duplicate key" in e for e in errors), errors)

    def test_unquoted_date_stays_a_string(self):
        errors = self.run_with(
            self.good.replace('date: "2026-10-29"', "date: 2026-10-29")
        )
        self.assertEqual(errors, [])

    def test_policy_without_rice_validates(self):
        self.assertNotIn("\nrice:\n", "\n" + self.good)
        self.assertEqual(self.run_with(self.good), [])
        with open(guard.SCHEMA, encoding="utf-8") as fh:
            schema = json.load(fh)
        self.assertNotIn("rice", schema["required"])
        self.assertEqual(
            sorted(schema["properties"]["merge"]["properties"]),
            ["class_a", "class_b", "core", "superseded_prs"],
        )

    def test_fleet_rice_block_validates_without_changing_merge(self):
        text = self.good.rstrip() + "\n" + FLEET_RICE
        self.assertEqual(self.run_with(text), [])
        doc = guard.yaml.load(text, Loader=guard.StrictLoader)
        self.assertFalse(doc["rice"]["alters_merge_policy"])
        self.assertEqual(doc["rice"]["gates"], ["p0", "sec", "ci", "commitment"])
        self.assertEqual(doc["merge"]["core"], "ask")
        self.assertEqual(doc["merge"]["class_a"], "auto_when_green")
        swapped = text.replace("  core: ask\n", "  core: auto_when_green\n", 1)
        self.assertEqual(self.run_with(swapped), [])
        rejected = text.replace("  core: ask\n", "  core: always\n", 1)
        errors = self.run_with(rejected)
        self.assertTrue(any("merge.core" in e for e in errors), errors)

    def test_rice_scope_accepts_pull_requests_and_planka_tickets(self):
        base = self.good.rstrip() + "\n" + FLEET_RICE
        for tickets in (
            "true",
            "false",
            "\n      - Review\n      - Human Review\n      - Triage",
            '\n      board_id: "1871240827385152638"',
        ):
            text = base.replace(
                '    planka_tickets:\n      board_id: "1871240827385152638"\n',
                f"    planka_tickets: {tickets}\n",
                1,
            )
            self.assertEqual(self.run_with(text), [], tickets)

    def test_rice_rejects_merge_changes_and_bad_values(self):
        text = self.good.rstrip() + "\n" + FLEET_RICE
        cases = {
            "alters_merge_policy": text.replace(
                "  alters_merge_policy: false\n", "  alters_merge_policy: true\n", 1
            ),
            "unknown": text.replace(
                "  github_label_sync: false\n",
                "  github_label_sync: false\n  changes_merge_class: true\n",
                1,
            ),
            "gate": text.replace(
                "    - commitment\n", "    - commitment\n    - merge\n", 1
            ),
            "confidence": text.replace(
                "scale: [100, 80, 50]", "scale: [100, 80, 20]", 1
            ),
            "tie_band": text.replace("  tie_band: 0.20\n", "  tie_band: 1.5\n", 1),
            "stale_days": text.replace(
                "    stale_days: 30\n", "    stale_days: 0\n", 1
            ),
            "planka string": text.replace(
                '    planka_tickets:\n      board_id: "1871240827385152638"\n',
                "    planka_tickets: Review\n",
                1,
            ),
            "planka empty": text.replace(
                '    planka_tickets:\n      board_id: "1871240827385152638"\n',
                "    planka_tickets: []\n",
                1,
            ),
            "planka dup": text.replace(
                '    planka_tickets:\n      board_id: "1871240827385152638"\n',
                "    planka_tickets: [Review, Review]\n",
                1,
            ),
        }
        for name, body in cases.items():
            errors = self.run_with(body)
            self.assertTrue(errors, name)
        self.assertTrue(
            any(
                "alters_merge_policy" in e
                for e in self.run_with(cases["alters_merge_policy"])
            )
        )
        self.assertTrue(
            any(
                "unknown key changes_merge_class" in e
                for e in self.run_with(cases["unknown"])
            )
        )
        self.assertTrue(
            any("planka_tickets" in e for e in self.run_with(cases["planka string"]))
        )

    def test_ax1_additive_keys_validate(self):
        text = (
            self.good.rstrip()
            + "\n"
            + """assistant:
  principal_client: axle-admin-example
  harness: claude_code_cli
  runtime_user: _axle-example
actions:
  allow: [aks-rollout-restart, argocd-hard-refresh]
  auto_run: [argocd-hard-refresh]
  cooldown_seconds: 1800
  targets:
    aks-rollout-restart:
      namespaces: [axle-hub]
      exclude: [kube-system]
    argocd-hard-refresh:
      apps: [hub]
plans:
  ttl_seconds: 86400
wake:
  per_thread_per_hour: 10
  per_author_per_hour: 30
assistant_merge:
  class_a: plan
  class_b: plan_own
  core: never
  protected_paths: ["custom-sensitive/**"]
release:
  signer: "https://github.com/example-org/axle/.github/workflows/build-images.yml@refs/heads/main"
  issuer: "https://token.actions.githubusercontent.com"
"""
        )
        self.assertEqual(self.run_with(text), [])
        bad_issues = self.good.replace("  create: auto\n", "  create: never\n", 1)
        self.assertTrue(
            any("issues.create" in e for e in self.run_with(bad_issues)),
            self.run_with(bad_issues),
        )

    def test_ax1_security_floor_refusals(self):
        over_ttl = self.good.rstrip() + "\nplans:\n  ttl: 96h\n"
        self.assertTrue(
            any("ttl" in e.lower() for e in self.run_with(over_ttl)),
            self.run_with(over_ttl),
        )
        med_auto = (
            self.good.rstrip()
            + "\nactions:\n  allow: [aks-rollout-restart]\n  auto_run: [aks-rollout-restart]\n"
            + "  targets:\n    aks-rollout-restart:\n      namespaces: [axle-hub]\n"
        )
        self.assertTrue(
            any("auto_run" in e for e in self.run_with(med_auto)),
            self.run_with(med_auto),
        )
        protected_allow = (
            self.good.rstrip() + "\nactions:\n  allow: [terraform-apply]\n"
        )
        self.assertTrue(
            any("protected" in e.lower() for e in self.run_with(protected_allow)),
            self.run_with(protected_allow),
        )
        core_merge = (
            self.good.rstrip() + "\nassistant_merge:\n  core: auto_when_green\n"
        )
        self.assertTrue(
            any("core" in e for e in self.run_with(core_merge)),
            self.run_with(core_merge),
        )
        negated_path = (
            self.good.rstrip()
            + '\nassistant_merge:\n  protected_paths: ["!policies/**"]\n'
        )
        self.assertTrue(
            any("protected_paths" in e for e in self.run_with(negated_path)),
            self.run_with(negated_path),
        )

    def test_ax1_guard_matches_kit_security_floor(self):
        kit_dir = os.path.join(os.path.dirname(FLEET), "kit", "hub-admin-assistant")
        floor_path = os.path.join(kit_dir, "security-floor.yaml")
        if not os.path.exists(floor_path):
            self.skipTest("kit/hub-admin-assistant not present outside axle repo")
        with open(floor_path, encoding="utf-8") as fh:
            floor = guard.yaml.safe_load(fh)
        self.assertEqual(guard.MIN_PLAN_TTL_SECONDS, floor["plans"]["min_ttl_seconds"])
        self.assertEqual(guard.MAX_PLAN_TTL_SECONDS, floor["plans"]["max_ttl_seconds"])
        self.assertEqual(guard.PROTECTED_EFFECTS, frozenset(floor["protected_effects"]))
        actions_dir = os.path.join(kit_dir, "actions")
        eligible = set()
        for name in sorted(os.listdir(actions_dir)):
            action_path = os.path.join(actions_dir, name, "action.yaml")
            if not os.path.isfile(action_path):
                continue
            with open(action_path, encoding="utf-8") as fh:
                action = guard.yaml.safe_load(fh)
            if (
                not action.get("protected_effect")
                and action.get("executor") != "attended"
                and action.get("risk") == floor["auto_run"]["required_risk"]
                and action.get("idempotency")
                == floor["auto_run"]["required_idempotency"]
            ):
                eligible.add(action["id"])
        self.assertEqual(guard.AUTO_RUN_ELIGIBLE_ACTIONS, frozenset(eligible))
        restricted = set()
        for entry in floor.get("restricted_action_classes") or []:
            if entry.get("auto_run") == "never":
                restricted.update(entry.get("actions") or [])
        self.assertEqual(guard.RESTRICTED_NEVER_AUTO, frozenset(restricted))
        self.assertIn("cloud-power-pause", restricted)
        self.assertIn("cloud-power-resume", restricted)

    def test_cloud_power_cannot_auto_run(self):
        text = self.good.rstrip() + "\nactions:\n  auto_run: [cloud-power-pause]\n"
        errors = self.run_with(text)
        self.assertTrue(any("restricted action class" in e for e in errors), errors)


FLEET_RICE = """
rice:
  enabled: true
  scope:
    pull_requests:
      repos: [example-org/example-fleet, example-org/example-product]
    issues: false
    planka_tickets:
      board_id: "1871240827385152638"
  alters_merge_policy: false
  note: >-
    Sets review order only. Does not change merge classes, auto_when_green,
    required checks, human gates (needs-human, Needs Casey), or production publish.
  gates:
    - p0
    - sec
    - ci
    - commitment
  reach:
    unit: hubs_spokes_agents_touched
    period_days: 30
  impact:
    scale: [3, 2, 1, 0.5, 0.25]
  confidence:
    scale: [100, 80, 50]
    below_scale:
      label: "rice:needs-discovery"
      action: send_back_for_discovery
  effort:
    unit: person_days
    basis: remaining_to_land
  strategic:
    gcp-cost: 1.5
    spoke-azure: 1.3
    tenant-d-azure: 1.2
    hub-pm: 1.1
    haa-workflow: 1.0
  aging:
    weekly_bump: 0.10
    cap: 0.50
    stale_days: 30
    stale_label: "rice:stale"
  tie_band: 0.20
  human_override: keep_and_note
  rescore:
    weekly: monday
    on_change: true
  planka:
    custom_fields: [Reach, Impact, Confidence, Effort, RICE, Gate, "Scored at"]
    labels: ["rice:gated", "rice:scored", "rice:needs-discovery", "rice:stale"]
    factor_comment: one_line_reason
  github_label_sync: false
"""


if __name__ == "__main__":
    unittest.main()
