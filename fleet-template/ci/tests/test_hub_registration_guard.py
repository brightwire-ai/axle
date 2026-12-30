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

    def test_spoke_values_pack_roster_inherits_or_rejects_conflicts(self):
        agents = [
            {"id": "main", "role": "Primary Assistant"},
            {"id": "reviewer", "role": "Reviewer"},
        ]
        doc = {
            "slug": "example",
            "gateway": {"policySet": "default", "servers": ["planka"]},
            "agents": agents,
        }
        # Omitting pack.roster is valid: spoke chart inherits registration agents directly.
        inherited = {
            "spokes/example/hub-registration.yaml": doc,
            "spokes/example/values.yaml": {"pack": {"name": "spoke-base"}},
        }
        self.assertEqual(guard.consistency(inherited), [])

        # Matching explicit pack.roster is also valid.
        matching = {
            "spokes/example/hub-registration.yaml": doc,
            "spokes/example/values.yaml": {"pack": {"roster": agents}},
        }
        self.assertEqual(guard.consistency(matching), [])

        # Explicitly empty pack.roster conflicts with declared registration agents.
        explicit_empty = {
            "spokes/example/hub-registration.yaml": doc,
            "spokes/example/values.yaml": {"pack": {"roster": []}},
        }
        self.assertTrue(
            any("pack.roster" in item for item in guard.consistency(explicit_empty))
        )

        # Mismatched explicit pack.roster fails closed.
        mismatched = {
            "spokes/example/hub-registration.yaml": doc,
            "spokes/example/values.yaml": {
                "pack": {"roster": [{"id": "main", "role": "Different"}]}
            },
        }
        self.assertTrue(
            any("pack.roster" in item for item in guard.consistency(mismatched))
        )

    def test_agents_must_match_spoke_model_profile_and_pack_version(self):
        path = "spokes/example/hub-registration.yaml"
        base = {
            "slug": "example",
            "gateway": {"policySet": "default", "servers": ["planka"]},
            "agents": [{"id": "main", "role": "Assistant", "model": "litellm/default"}],
        }
        self.assertEqual(guard.check_path(path, base), [])

        bad_model = {
            **base,
            "agents": [{"id": "main", "role": "Assistant", "model": "default"}],
        }
        self.assertTrue(
            any("provider/model" in item for item in guard.check_path(path, bad_model))
        )

        bad_profile = {**base, "profile": "custom"}
        self.assertTrue(
            any("profile" in item for item in guard.check_path(path, bad_profile))
        )

        bad_version = {**base, "pack": {"name": "spoke-base", "version": "latest"}}
        self.assertTrue(
            any("version" in item for item in guard.check_path(path, bad_version))
        )

        ok_version = {
            **base,
            "profile": "standard",
            "pack": {"name": "spoke-base", "version": "0.4.119"},
        }
        self.assertEqual(guard.check_path(path, ok_version), [])


if __name__ == "__main__":
    unittest.main()
