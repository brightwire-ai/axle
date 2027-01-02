"""Onboarding docs must cite the landed test-spoke readiness rows.

PRs that added §3c and §3d left the runbook, checklist, and fleet guide
claiming those rows did not exist, or commissioning a spoke on telemetry
health alone. These assertions fail on that stale text.
"""

import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[3]
RUNBOOK = ROOT / "docs/runbooks/spoke-creation.md"
CHECKLIST = ROOT / "docs/runbooks/spoke-onboarding-checklist.md"
GUIDE = ROOT / "docs/operations/fleet-operations-guide.md"
TEMPLATES = (
    ROOT / "deploy/templates/spoke-deployment.yaml",
    ROOT / "services/mcp/planka/templates/spoke-deployment.yaml",
)


class SpokeCreationDocsTest(unittest.TestCase):
    def test_runbook_records_automated_default_checks(self):
        text = RUNBOOK.read_text()
        self.assertIn("§3c", text)
        self.assertIn("§3d", text)
        self.assertIn("agent-to-agent core seats", text)
        self.assertIn("channel DM/group policy", text)
        self.assertNotIn("does not yet emit an automated row", text)
        self.assertNotIn(
            "automated DM/group policy assertion inside `test-spoke.sh` is tracked",
            text,
        )
        self.assertIn("--new-spoke", text)

    def test_checklist_records_automated_default_checks(self):
        text = CHECKLIST.read_text()
        self.assertIn("§3c", text)
        self.assertIn("§3d", text)
        self.assertNotIn("automated `test-spoke.sh` row tracked separately", text)

    def test_board_templates_record_automated_default_checks(self):
        for path in TEMPLATES:
            text = path.read_text()
            self.assertIn("§3c", text, path)
            self.assertIn("§3d", text, path)
            self.assertNotIn("does not yet emit an automated row", text, path)

    def test_fleet_guide_does_not_commission_on_telemetry_health_alone(self):
        text = GUIDE.read_text()
        self.assertNotIn(
            "Commission when `GET /api/tenants/<slug>/telemetry` reports `health: ok` and no drift.",
            text,
        )
        self.assertIn("spoke-creation.md", text)


if __name__ == "__main__":
    unittest.main()
