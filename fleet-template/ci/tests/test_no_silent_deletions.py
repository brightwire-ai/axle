"""Unit tests for ci/no_silent_deletions.py (stdlib unittest + PyYAML).

Run from the repo root: python3 -m unittest discover -s ci/tests -v
"""

import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import no_silent_deletions as nsd  # noqa: E402

MODULES_BASE = """
modules:
  - name: planka
    enabled: true
  - name: twenty
    enabled: true
  - name: mattermost
    enabled: true
"""
MODULES_HEAD_DROPPED = """
modules:
  - name: planka
    enabled: true
"""
MODULES_HEAD_RENAMED = """
modules:
  - name: planka
    enabled: true
  - name: twenty-crm
    enabled: true
  - name: mattermost
    enabled: true
"""
HUB_BASE = """
keycloak:
  realmBootstrap:
    tenantRealms:
      - slug: canary
      - slug: example-tenant
controlApi:
  tenants:
    - slug: canary
    - slug: example-tenant
governedGateway:
  tenants:
    canary: {policySet: default}
    example-tenant: {policySet: default}
mcp:
  servers:
    planka:
      tenants: [canary, example-tenant]
    outlook:
      tenants: [canary]
"""
HUB_HEAD = """
keycloak:
  realmBootstrap:
    tenantRealms:
      - slug: canary
controlApi:
  tenants:
    - slug: canary
    - slug: example-tenant
governedGateway:
  tenants:
    canary: {policySet: default}
mcp:
  servers:
    planka:
      tenants: [canary]
"""


def run(base, head, pr_text=""):
    return nsd.evaluate(base, head, pr_text)


class SilentRemoval(unittest.TestCase):
    def test_dropped_modules_fail_without_token(self):
        v = run(
            {"spokes/canary/modules.yaml": MODULES_BASE},
            {"spokes/canary/modules.yaml": MODULES_HEAD_DROPPED},
        )
        self.assertEqual(
            sorted(r.key for r in v), ["modules.mattermost", "modules.twenty"]
        )
        self.assertIn("[remove:modules.twenty]", v[1].describe())

    def test_every_watched_hub_collection(self):
        v = run({"hub/values.yaml": HUB_BASE}, {"hub/values.yaml": HUB_HEAD})
        self.assertEqual(
            sorted(r.key for r in v),
            [
                "governedGateway.tenants.example-tenant",
                "keycloak.realmBootstrap.tenantRealms.example-tenant",
                "mcp.servers.outlook",
                "mcp.servers.outlook.tenants.canary",
                "mcp.servers.planka.tenants.example-tenant",
            ],
        )

    def test_deleted_file_counts_as_removal(self):
        v = run(
            {"spokes/canary/modules.yaml": MODULES_BASE},
            {"spokes/canary/modules.yaml": None},
        )
        self.assertEqual(len(v), 3)

    def test_model_list_and_versions(self):
        base = {
            "bootstrap/values/llm-proxy.yaml": "proxy_config:\n  model_list:\n    - model_name: a\n    - model_name: b\n",
            "versions.yaml": "modules:\n  planka: '1'\n  twenty: '1'\naxle:\n  charts:\n    axle-spoke: '1'\n    axle-hub: '1'\n",
            "roster.yaml": "order:\n  - canary\n  - example-tenant\n",
        }
        head = {
            "bootstrap/values/llm-proxy.yaml": "proxy_config:\n  model_list:\n    - model_name: a\n",
            "versions.yaml": "modules:\n  planka: '1'\naxle:\n  charts:\n    axle-spoke: '1'\n",
            "roster.yaml": "order:\n  - canary\n",
        }
        self.assertEqual(
            sorted(r.key for r in run(base, head)),
            [
                "axle.charts.axle-hub",
                "modules.twenty",
                "order.example-tenant",
                "proxy_config.model_list.b",
            ],
        )

    def test_model_catalog_move_preserves_children(self):
        old = "proxy_config:\n  model_list:\n    - model_name: a\n    - model_name: b\n"
        moved = (
            "proxy_config:\n  model_list:\n    - model_name: a\n    - model_name: b\n"
        )
        base = {"bootstrap/values/llm-proxy.yaml": old, "llm/models.yaml": None}
        head = {
            "bootstrap/values/llm-proxy.yaml": "proxy_config:\n  router_settings: {}\n",
            "llm/models.yaml": moved,
        }
        self.assertEqual(run(base, head), [])
        head["llm/models.yaml"] = "proxy_config:\n  model_list:\n    - model_name: a\n"
        self.assertEqual(
            [r.key for r in run(base, head)], ["proxy_config.model_list.b"]
        )


class AllowedRemoval(unittest.TestCase):
    def test_full_path_token_allows(self):
        v = run(
            {"spokes/canary/modules.yaml": MODULES_BASE},
            {"spokes/canary/modules.yaml": MODULES_HEAD_DROPPED},
            "chore: retire boards\n\n[remove:modules.twenty] [remove:modules.mattermost]",
        )
        self.assertEqual(v, [])

    def test_bare_child_token_allows(self):
        v = run(
            {"hub/values.yaml": HUB_BASE},
            {"hub/values.yaml": HUB_HEAD},
            "offboard example-tenant [remove:example-tenant] [remove:mcp.servers.outlook] [remove:mcp.servers.outlook.tenants.canary]",
        )
        self.assertEqual(v, [])

    def test_token_for_one_child_does_not_cover_another(self):
        v = run(
            {"spokes/canary/modules.yaml": MODULES_BASE},
            {"spokes/canary/modules.yaml": MODULES_HEAD_DROPPED},
            "[remove:modules.twenty]",
        )
        self.assertEqual([r.key for r in v], ["modules.mattermost"])

    def test_additions_and_value_edits_are_free(self):
        head = MODULES_BASE + "  - name: docs\n    enabled: false\n"
        self.assertEqual(
            run(
                {"spokes/canary/modules.yaml": MODULES_BASE},
                {"spokes/canary/modules.yaml": head},
            ),
            [],
        )
        self.assertEqual(
            run(
                {"spokes/canary/modules.yaml": None},
                {"spokes/canary/modules.yaml": MODULES_BASE},
            ),
            [],
        )


class Rename(unittest.TestCase):
    def test_rename_is_a_removal_with_a_hint(self):
        v = run(
            {"spokes/canary/modules.yaml": MODULES_BASE},
            {"spokes/canary/modules.yaml": MODULES_HEAD_RENAMED},
        )
        self.assertEqual([r.key for r in v], ["modules.twenty"])
        self.assertEqual(v[0].added, ["twenty-crm"])
        self.assertIn("rename", v[0].describe())

    def test_rename_allowed_with_token(self):
        v = run(
            {"spokes/canary/modules.yaml": MODULES_BASE},
            {"spokes/canary/modules.yaml": MODULES_HEAD_RENAMED},
            "rename twenty [remove:modules.twenty]",
        )
        self.assertEqual(v, [])


if __name__ == "__main__":
    unittest.main()
