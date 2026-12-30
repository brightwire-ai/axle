"""Spoke hub registration: allowlist copies, split/apply round trip, rejections."""

from __future__ import annotations

import json
import pathlib
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "tools" / "fleet"))
sys.path.insert(0, str(ROOT / "fleet-template" / "ci"))

import hub_registration_guard as guard  # noqa: E402
from fleetlib.hub_registration import (  # noqa: E402
    RegistrationError,
    apply_documents,
    apply_spoke_roster,
    roster_from_registration,
    split_spoke,
)

SCHEMA = ROOT / "schemas" / "hub-registration.v1.json"
COPIES = [
    ROOT / "charts" / "axle-hub" / "files" / "hub-registration.v1.json",
    ROOT / "fleet-template" / "ci" / "hub-registration.v1.json",
]


def spoke_values():
    return {
        "controlApi": {
            "tenants": [
                {"slug": "hub", "displayName": "Hub", "namespace": "hub"},
                {
                    "slug": "example",
                    "displayName": "Example",
                    "profile": "standard",
                    "packName": "spoke-base",
                    "packVersion": "0.1.0",
                },
            ]
        },
        "governedGateway": {
            "tenants": {
                "hub": {
                    "policySet": "default",
                    "servers": ["planka"],
                    "personas": ["main"],
                },
                "example": {
                    "policySet": "default",
                    "servers": ["planka", "serpapi"],
                    "personas": ["main"],
                    "rateLimitPerMinute": 120,
                },
            }
        },
        "mcp": {
            "servers": {
                "planka": {"enabled": True, "tenants": ["hub", "example"]},
                "serpapi": {"enabled": True, "tenants": ["example"]},
                "gmail": {"enabled": True, "tenants": ["hub"]},
            }
        },
        "keycloak": {
            "realmBootstrap": {
                "tenantRealms": [
                    {
                        "slug": "example",
                        "displayName": "Example",
                        "clients": [
                            {
                                "clientId": "planka",
                                "redirectUris": ["https://boards.example.test/*"],
                                "webOrigins": ["https://boards.example.test"],
                            }
                        ],
                    }
                ]
            }
        },
        "runners": {
            "tenantContentRepos": {
                "example": [
                    {
                        "repo": "example-org/example-content",
                        "paths": ["wiki/**"],
                        "ops": ["write", "fetch"],
                        "wikiReviewer": "product-lead",
                    }
                ]
            }
        },
    }


class AllowlistTests(unittest.TestCase):
    def test_copies_match_schema(self):
        raw = SCHEMA.read_text()
        for path in COPIES:
            self.assertEqual(path.read_text(), raw, path)
        schema = json.loads(
            (ROOT / "charts" / "axle-hub" / "values.schema.json").read_text()
        )
        doc = schema["properties"]["hubRegistration"]["properties"]["documents"][
            "additionalProperties"
        ]
        servers = doc["properties"]["gateway"]["properties"]["servers"]["items"]["enum"]
        clients = doc["properties"]["realm"]["properties"]["clients"]["items"][
            "properties"
        ]["clientId"]["enum"]
        allow = json.loads(raw)
        self.assertEqual(servers, allow["servers"])
        self.assertEqual(clients, allow["clients"])
        self.assertEqual(
            doc["properties"]["gateway"]["properties"]["policySet"]["const"], "default"
        )


class RoundTripTests(unittest.TestCase):
    def test_split_apply_keeps_inline_shape(self):
        stripped, doc = split_spoke(spoke_values(), "example")
        self.assertEqual(doc["gateway"]["policySet"], "default")
        self.assertNotIn("example", stripped["governedGateway"]["tenants"])
        self.assertEqual(stripped["mcp"]["servers"]["planka"]["tenants"], ["hub"])
        self.assertEqual(stripped["mcp"]["servers"]["gmail"]["tenants"], ["hub"])
        merged = apply_documents(stripped, [doc])
        self.assertEqual(merged, spoke_values())

    def test_business_server_stays_inline(self):
        values = spoke_values()
        values["mcp"]["servers"]["gmail"]["tenants"] = ["hub", "example"]
        with self.assertRaises(RegistrationError):
            split_spoke(values, "example")

    def test_custom_policy_set_stays_inline(self):
        values = spoke_values()
        values["governedGateway"]["tenants"]["example"]["policySet"] = "custom"
        with self.assertRaises(RegistrationError):
            split_spoke(values, "example")

    def test_apply_rejects_gmail_and_secrets(self):
        base = {"mcp": {"servers": {"gmail": {"enabled": True, "tenants": []}}}}
        with self.assertRaises(RegistrationError):
            apply_documents(
                base,
                [
                    {
                        "slug": "example",
                        "gateway": {"policySet": "default", "servers": ["gmail"]},
                    }
                ],
            )
        with self.assertRaises(RegistrationError):
            apply_documents(
                {"mcp": {"servers": {"planka": {"enabled": True, "tenants": []}}}},
                [
                    {
                        "slug": "example",
                        "gateway": {"policySet": "default", "servers": ["planka"]},
                        "tenantPolicy": {"planka": {}},
                    }
                ],
            )

    def test_guard_rejects_a_business_server_file(self):
        errors = guard.check_path(
            "spokes/example/hub-registration.yaml",
            {
                "slug": "example",
                "gateway": {"policySet": "default", "servers": ["gmail"]},
            },
        )
        self.assertTrue(any("gmail" in item for item in errors))
        clean = guard.check_path(
            "spokes/example/hub-registration.yaml",
            {
                "slug": "example",
                "gateway": {"policySet": "default", "servers": ["planka"]},
            },
        )
        self.assertEqual(clean, [])

    def test_guard_validates_content_repo_wiki_reviewer(self):
        bad = guard.check_path(
            "spokes/example/hub-registration.yaml",
            {
                "slug": "example",
                "contentRepos": [
                    {
                        "repo": "example-org/example-content",
                        "paths": ["wiki/**"],
                        "ops": ["write"],
                        "wikiReviewer": "Invalid Persona!",
                    }
                ],
            },
        )
        self.assertTrue(any("wikiReviewer" in item for item in bad), bad)
        non_wiki = guard.check_path(
            "spokes/example/hub-registration.yaml",
            {
                "slug": "example",
                "contentRepos": [
                    {
                        "repo": "example-org/example-site",
                        "paths": ["site/**"],
                        "ops": ["write"],
                        "wikiReviewer": "product-lead",
                    }
                ],
            },
        )
        self.assertTrue(
            any("requires paths to allow wiki/**" in item for item in non_wiki),
            non_wiki,
        )
        good = guard.check_path(
            "spokes/example/hub-registration.yaml",
            {
                "slug": "example",
                "contentRepos": [
                    {
                        "repo": "example-org/example-content",
                        "paths": ["wiki/**"],
                        "ops": ["write"],
                        "wikiReviewer": "product-lead",
                    }
                ],
            },
        )
        self.assertEqual(good, [])

    def test_core_agent_roster_accepted_and_validated(self):
        good = guard.check_path(
            "spokes/example/hub-registration.yaml",
            {
                "slug": "example",
                "gateway": {"policySet": "default", "servers": ["planka"]},
                "agents": [
                    {
                        "id": "main",
                        "role": "Assistant",
                        "tools": ["read", "write"],
                        "model": "litellm/default",
                        "skills": ["docs"],
                    },
                    {
                        "id": "reviewer",
                        "role": "Reviewer",
                        "tools": {"allow": ["read"], "deny": ["exec"]},
                        "model": {
                            "primary": "litellm/gemini-2.5-pro",
                            "fallbacks": ["litellm/default"],
                        },
                    },
                ],
            },
        )
        self.assertEqual(good, [])
        cases = [
            ([], "non-empty list"),
            ("bad", "non-empty list"),
            (["not-a-map"], "mappings"),
            ([{"id": "main", "role": "Assistant", "extra": True}], "unknown key extra"),
            ([{"id": "Bad!", "role": "Assistant"}], "persona id"),
            (
                [
                    {"id": "main", "role": "Assistant"},
                    {"id": "main", "role": "Duplicate"},
                ],
                "duplicate",
            ),
            ([{"id": "main"}], "role"),
            ([{"id": "main", "role": "   "}], "role"),
            ([{"id": "main", "role": "a" * 121}], "role"),
            ([{"id": "main", "role": "Assistant", "tools": "read"}], "tools"),
            (
                [{"id": "main", "role": "Assistant", "tools": {"extra": ["read"]}}],
                "tools",
            ),
            ([{"id": "main", "role": "Assistant", "tools": {"allow": [""]}}], "tools"),
            ([{"id": "main", "role": "Assistant", "model": "   "}], "model"),
            ([{"id": "main", "role": "Assistant", "model": {"primary": ""}}], "model"),
            (
                [
                    {
                        "id": "main",
                        "role": "Assistant",
                        "model": {"primary": "litellm/default", "extra": 1},
                    }
                ],
                "model",
            ),
            (
                [
                    {
                        "id": "main",
                        "role": "Assistant",
                        "model": {"primary": "litellm/default", "fallbacks": [""]},
                    }
                ],
                "model",
            ),
            ([{"id": "main", "role": "Assistant", "skills": [""]}], "skills"),
        ]
        for bad_agents, needle in cases:
            errs = guard.check_path(
                "spokes/example/hub-registration.yaml",
                {
                    "slug": "example",
                    "gateway": {"policySet": "default", "servers": ["planka"]},
                    "agents": bad_agents,
                },
            )
            self.assertTrue(any(needle in item for item in errs), (bad_agents, errs))

    def test_roster_from_registration_and_apply_spoke_roster(self):
        agents = [
            {
                "id": "main",
                "role": "Assistant",
                "tools": ["read", "write"],
                "model": "litellm/default",
                "skills": ["docs"],
            },
            {
                "id": "reviewer",
                "role": "Reviewer",
                "tools": {"allow": ["read"], "deny": ["exec"]},
                "model": {
                    "primary": "litellm/gemini-2.5-pro",
                    "fallbacks": ["litellm/default"],
                },
            },
        ]
        self.assertEqual(roster_from_registration({"slug": "example"}), [])
        self.assertEqual(
            roster_from_registration({"slug": "example", "agents": agents}), agents
        )
        with self.assertRaises(RegistrationError):
            roster_from_registration({"slug": "example", "agents": []})

        original = {"profile": "standard", "pack": {"name": "spoke-base"}}
        updated = apply_spoke_roster(original, {"slug": "example", "agents": agents})
        self.assertEqual(updated["pack"]["roster"], agents)
        self.assertEqual(updated["pack"]["name"], "spoke-base")
        self.assertNotIn("roster", original["pack"])

        unchanged = apply_spoke_roster(original, {"slug": "example"})
        self.assertEqual(unchanged, original)

    def test_agents_round_trip_and_derive_personas(self):
        agents = [
            {"id": "main", "role": "Assistant"},
            {"id": "reviewer", "role": "Reviewer"},
        ]
        values = spoke_values()
        values["controlApi"]["tenants"][1]["agents"] = agents
        stripped, doc = split_spoke(values, "example")
        self.assertEqual(doc["agents"], agents)
        self.assertEqual(apply_documents(stripped, [doc]), values)

        no_personas_doc = dict(
            doc, gateway={"policySet": "default", "servers": ["planka", "serpapi"]}
        )
        merged = apply_documents(stripped, [no_personas_doc])
        self.assertEqual(
            merged["governedGateway"]["tenants"]["example"]["personas"],
            ["main", "reviewer"],
        )


if __name__ == "__main__":
    unittest.main()
