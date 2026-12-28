"""Class-b spoke registrations cannot name a business MCP server."""

import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import hub_registration_guard as guard  # noqa: E402


class GuardTests(unittest.TestCase):
    def test_planka_is_allowed_and_gmail_is_not(self):
        path = "spokes/example/hub-registration.yaml"
        ok = {
            "slug": "example",
            "gateway": {"policySet": "default", "servers": ["planka"]},
        }
        self.assertEqual(guard.check_path(path, ok), [])
        bad = {
            "slug": "example",
            "gateway": {"policySet": "default", "servers": ["gmail"]},
        }
        self.assertTrue(any("gmail" in item for item in guard.check_path(path, bad)))

    def test_slug_must_match_the_directory(self):
        errors = guard.check_path(
            "spokes/example/hub-registration.yaml",
            {
                "slug": "other",
                "gateway": {"policySet": "default", "servers": ["planka"]},
            },
        )
        self.assertTrue(any("directory" in item for item in errors))

    def test_aggregate_must_match_the_per_slug_file(self):
        doc = {
            "slug": "example",
            "gateway": {"policySet": "default", "servers": ["planka"]},
        }
        files = {
            "spokes/example/hub-registration.yaml": doc,
            "hub/spoke-registrations.yaml": {
                "hubRegistration": {"documents": {"example": doc}}
            },
        }
        self.assertEqual(guard.consistency(files), [])
        files["hub/spoke-registrations.yaml"]["hubRegistration"]["documents"][
            "example"
        ] = {"slug": "example"}
        self.assertTrue(guard.consistency(files))

    def test_secret_key_is_rejected(self):
        errors = guard.validate(
            {
                "slug": "example",
                "gateway": {
                    "policySet": "default",
                    "servers": ["planka"],
                    "secrets": {},
                },
            }
        )
        self.assertTrue(errors)


if __name__ == "__main__":
    unittest.main()
