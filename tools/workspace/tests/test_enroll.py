import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

MODULE = Path(__file__).resolve().parents[1] / "enroll.py"
spec = importlib.util.spec_from_file_location("enroll", MODULE)
enroll = importlib.util.module_from_spec(spec)
spec.loader.exec_module(enroll)


def configuration(provider="google"):
    return {
        "version": 1,
        "spoke": "example-spoke",
        "provider": provider,
        "providerTenantId": "C012345"
        if provider == "google"
        else "00000000-0000-4000-8000-000000000001",
        "domains": ["example.test"],
        "capabilities": sorted(enroll.CAPABILITIES),
        "roots": [
            {
                "kind": "shared-drive" if provider == "google" else "sharepoint-site",
                "id": "test-root",
            }
        ],
        "employees": {
            "selection": "selected",
            "includedSubjects": ["employee-1", "employee-2"],
            "excludedSubjects": ["hr-employee"],
            "exclusionRationale": "Pilot excludes HR and all unselected employees.",
            "retentionDays": 30,
        },
    }


class EnrollmentTests(unittest.TestCase):
    def test_google_no_future_write_or_send_scope_and_split_subject_authority(self):
        output = enroll.plan(configuration())
        roles = {i["role"]: i for i in output["identities"]}
        self.assertEqual(roles["document-reader"]["delegation"], "none")
        self.assertEqual(
            roles["mail-ingestor"]["scopes"], [enroll.GOOGLE + "gmail.readonly"]
        )
        self.assertEqual(
            roles["calendar-ingestor"]["scopes"], [enroll.GOOGLE + "calendar.readonly"]
        )
        self.assertIn("do not restrict", roles["mail-ingestor"]["nativeBoundary"])
        self.assertFalse(output["ready"])
        self.assertFalse(output["reset"]["automaticDeletion"])
        self.assertNotIn("gmail.send", json.dumps(output))

    def test_microsoft_selected_sites_and_scoped_rbac_without_additive_entra_mail(self):
        output = enroll.plan(configuration("microsoft"))
        roles = {i["role"]: i for i in output["identities"]}
        self.assertEqual(roles["document-reader"]["scopes"], ["Sites.Selected"])
        self.assertEqual(
            roles["document-reader"]["resourceBindings"][0]["role"], "read"
        )
        self.assertEqual(roles["mail-ingestor"]["scopes"], [])
        self.assertEqual(
            roles["mail-ingestor"]["exchangeRoles"], ["Application Mail.Read"]
        )
        self.assertEqual(
            roles["calendar-ingestor"]["exchangeRoles"], ["Application Calendars.Read"]
        )
        self.assertNotIn("Mail.Send", json.dumps(output))
        self.assertIn(
            "verify-no-interactive-cross-employee-mail", output["unmetPrerequisites"]
        )

    def test_document_only_does_not_request_employee_or_directory_authority(self):
        for provider in ("google", "microsoft"):
            config = configuration(provider)
            config.update(capabilities=["documents.read"], employees=None)
            self.assertEqual(
                [i["role"] for i in enroll.plan(config)["identities"]],
                ["document-reader"],
            )

    def test_fingerprint_stable_under_order_and_changes_with_policy(self):
        config = configuration()
        original = enroll.plan(config)
        config["capabilities"].reverse()
        config["employees"]["includedSubjects"].reverse()
        self.assertEqual(original, enroll.plan(config))
        config["employees"]["retentionDays"] = 60
        self.assertNotEqual(
            original["configFingerprint"], enroll.plan(config)["configFingerprint"]
        )

    def test_unknown_fields_capabilities_provider_mismatch_and_privacy_omissions_rejected(
        self,
    ):
        changes = [
            {"version": True},
            {"version": 2},
            {"clientSecret": "NEVER-ECHO"},
            {"capabilities": ["mail.send"]},
            {"provider": "other"},
            {"providerTenantId": "example.test"},
            {"roots": []},
            {"roots": [{"kind": "sharepoint-site", "id": "root"}]},
            {"employees": None},
            {"domains": ["*.example.test"]},
        ]
        for change in changes:
            with self.subTest(change=change), self.assertRaises(ValueError):
                enroll.plan({**configuration(), **change})
        for change in [
            {"selection": "all"},
            {"retentionDays": True},
            {"retentionDays": 0},
            {"exclusionRationale": ""},
            {"includedSubjects": []},
            {"excludedSubjects": ["employee-1"]},
        ]:
            config = configuration()
            config["employees"].update(change)
            with self.subTest(change=change), self.assertRaises(ValueError):
                enroll.plan(config)

    def test_all_active_humans_requires_explicit_exclusions_review(self):
        config = configuration()
        config["employees"].update(selection="all-active-humans", includedSubjects=[])
        self.assertFalse(enroll.plan(config)["ready"])

    def test_cli_does_not_echo_accidental_secrets_or_parser_excerpt(self):
        with tempfile.TemporaryDirectory() as temp:
            f = Path(temp) / "config.json"
            for content in [
                '{"secret":"NEVER-ECHO",',
                json.dumps({**configuration(), "clientSecret": "NEVER-ECHO"}),
            ]:
                f.write_text(content)
                p = subprocess.run(
                    [sys.executable, str(MODULE), str(f)],
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(p.returncode, 2)
                self.assertNotIn("NEVER-ECHO", p.stdout + p.stderr)
                self.assertEqual(p.stdout, "")


if __name__ == "__main__":
    unittest.main()
