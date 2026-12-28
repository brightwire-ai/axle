#!/usr/bin/env python3
"""ci/doc_lint.py: each check against a small fixture repository, then the real repository (plan unit A13)."""

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import doc_lint

ROOT = Path(__file__).resolve().parents[1]

OUTPUTS_TF = """
output "postgres_fqdn" {
  value = 1
}
output "subnet_cidrs" {
  value = {}
}
output "identity_client_ids" {
  value = {}
}
output "entra_hub_admins_group_object_id" {
  value = 1
}
"""

HUB_VALUES = """
keycloak:
  realmBootstrap:
    network:
      apiServerCidrs: []
    hubRealm:
      identityProviders:
        - alias: microsoft
          groupClaim:
            claim: groups
            value: ""
controlApi:
  chat:
    provider: mattermost
    teams:
      serviceUrl: ""
      opsConversationId: ""
  tenants: {}
"""

HUB_SCHEMA = {
    "type": "object",
    "properties": {
        "cloud": {
            "type": "object",
            "properties": {
                "azure": {
                    "type": "object",
                    "properties": {"keyVaultPrefix": {"type": "string"}},
                }
            },
        },
        "mcp": {"type": "object", "additionalProperties": {"type": "object"}},
    },
}

PLATFORM_VALUES = """
edge:
  domain: ""
  splitHorizon:
    hosts:
      - name: ""
"""


def write(root, rel, text):
    p = Path(root) / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")


class Fixture(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        write(self.root, "terraform/azure/envs/_template/outputs.tf", OUTPUTS_TF)
        write(
            self.root,
            "terraform/azure/envs/_template/bootstrap/outputs.tf",
            'output "backend_hcl" {\n  value = 1\n}\n',
        )
        write(
            self.root,
            "terraform/gcp/envs/example/outputs.tf",
            'output "tenant_bucket_names" {\n  value = 1\n}\n',
        )
        write(self.root, "charts/axle-hub/values.yaml", HUB_VALUES)
        write(self.root, "charts/axle-hub/values.schema.json", json.dumps(HUB_SCHEMA))
        write(self.root, "charts/axle-platform/values.yaml", PLATFORM_VALUES)
        write(
            self.root,
            "modules/planka/chart/values.yaml",
            "tenant:\n  azure:\n    clientId: ''\n",
        )
        write(self.root, "tools/release/import-release.sh", "#!/bin/sh\n")
        write(self.root, "fleet-template/hub/values.yaml", "{}\n")
        write(self.root, "fleet-template/tools/install/credentials.sh", "#!/bin/sh\n")
        write(self.root, "docs/runbooks/other.md", "# other\n")

    def tearDown(self):
        self.tmp.cleanup()

    def doc(self, text, rel="docs/runbooks/azure-hub-install.md"):
        write(self.root, rel, text)
        findings, counts = doc_lint.lint(self.root)
        return [str(f) for f in findings], counts


class OutputsTest(Fixture):
    def test_command_prose_and_table_forms_pass(self):
        findings, counts = self.doc(
            "terraform output -raw postgres_fqdn\n"
            "terraform -chdir=terraform/azure/envs/_template output -json identity_client_ids\n"
            "terraform output -raw backend_hcl > ../backend.hcl\n"
            "terraform output -json > fleet-inputs.json\n"
            "the Terraform output `subnet_cidrs.private_endpoints` feeds it\n"
            "| Terraform output | Fleet value |\n|---|---|\n"
            '| `identity_client_ids["cert-manager"]`, `entra_hub_admins_group_object_id` | hub `x` |\n'
            "| (fleet roster) | platform |\n"
        )
        self.assertEqual(findings, [])
        self.assertEqual(counts["outputs"], 6)

    def test_missing_outputs_are_named(self):
        findings, _ = self.doc(
            "terraform output -raw tenant_bucket_names\n"
            'Terraform output `group_object_ids["hub_admins"]`\n'
            "| Output | Becomes |\n|---|---|\n| `platform_cloud_azure` | hub |\n"
        )
        self.assertEqual(len(findings), 3, findings)
        self.assertIn("tenant_bucket_names", findings[0])
        self.assertIn("group_object_ids", findings[1])
        self.assertIn("platform_cloud_azure", findings[2])

    def test_table_column_ends_with_the_table(self):
        findings, _ = self.doc(
            "| Output | x |\n|---|---|\n| `postgres_fqdn` | y |\n\n| Name | z |\n|---|---|\n| `not_an_output` | w |\n"
        )
        self.assertEqual(findings, [])


class ValuesTest(Fixture):
    def test_qualified_keys_resolve(self):
        findings, counts = self.doc(
            'hub `keycloak.realmBootstrap.network.apiServerCidrs: ["<ip>/32"]`\n'
            "hub `controlApi.chat.teams.{serviceUrl, opsConversationId}` and `controlApi.chat.provider`\n"
            "hub `hubRealm.identityProviders[microsoft].groupClaim.value`\n"
            "hub `cloud.azure.keyVaultPrefix` from the schema, `mcp.servers.anything` open map\n"
            "hub `controlApi.tenants.<slug>.profile`\n"
            "platform `edge.splitHorizon.hosts[0].name: auth.<zone>`\n"
            "spoke and module `tenant.azure.clientId`\n"
        )
        self.assertEqual(findings, [])
        self.assertEqual(counts["values"], 9)

    def test_wrong_keys_are_named(self):
        findings, _ = self.doc(
            "hub `controlApi.chat.teams.channelId`\n"
            "platform `edge.domains`, `edge.splitHorizon.hosts[0].port`\n"
            "hub `keycloak.realmBootstrap.network.apiServerCidrs.extra`\n"
        )
        self.assertEqual(len(findings), 4, findings)
        self.assertIn("controlApi.chat.teams.channelId", findings[0])
        self.assertIn("charts/axle-platform", findings[1])

    def test_unqualified_upstream_and_file_tokens_are_not_checked(self):
        findings, counts = self.doc(
            "`edge.nothing.here` alone\n"
            "keycloak `database.hostname` (upstream chart)\n"
            "hub `values.yaml` and `bootstrap/values/x.yaml`\n"
            "platform `edge.domain`; then the `nothing.else` after prose\n"
        )
        self.assertEqual(findings, [])
        self.assertEqual(counts["values"], 1)  # only platform edge.domain

    def test_hostname_after_chart_word_is_flagged(self):
        findings, _ = self.doc("hub `auth.example.com`\n")
        self.assertEqual(len(findings), 1)


class PathsAndLinksTest(Fixture):
    def test_paths(self):
        findings, counts = self.doc(
            "`tools/release/import-release.sh`, `tools/install/credentials.sh` (fleet), `hub/values.yaml`,\n"
            "`tools/axle/tools/release/import-release.sh` (vendored), `tools/axle/`, `spokes/<slug>/values.yaml`,\n"
            "`kube-system/coredns-custom`, `rg-<prefix>-*`, `https://example.com/a/b`, `../fleet-inputs.json`\n"
        )
        self.assertEqual(findings, [])
        self.assertEqual(counts["paths"], 5)

    def test_missing_path(self):
        findings, _ = self.doc("`tools/release/missing.sh` and `hub/teams-app.yaml`\n")
        self.assertEqual(len(findings), 2, findings)

    def test_links(self):
        findings, _ = self.doc(
            "[a](other.md) [b](other.md#x) [c](https://example.com) [d](#local) [e](missing.md)\n"
        )
        self.assertEqual(len(findings), 1, findings)
        self.assertIn("missing.md", findings[0])


class ChartCommentsTest(Fixture):
    def test_chart_comments(self):
        write(
            self.root,
            "charts/axle-hub/templates/_helpers.tpl",
            "{{/* Terraform output entra_hub_admins_group_object_id; gcp: Terraform tenant_bucket_names */}}\n"
            '{{/* Terraform output group_object_ids["hub_admins"] */}}\n',
        )
        write(
            self.root,
            "modules/planka/chart/values.yaml",
            "# azure: Terraform `tenant_bucket_list`\ntenant: {}\n",
        )
        findings, counts = doc_lint.lint(self.root)
        findings = [str(f) for f in findings]
        self.assertEqual(len(findings), 2, findings)
        self.assertTrue(
            any("group_object_ids" in f and "_helpers.tpl:2" in f for f in findings)
        )
        self.assertTrue(any("tenant_bucket_list" in f for f in findings))
        self.assertEqual(counts["chart comments"], 4)


class RepositoryTest(unittest.TestCase):
    def test_repository_is_clean(self):
        findings, counts = doc_lint.lint(str(ROOT))
        self.assertEqual([str(f) for f in findings], [])
        for k in ("outputs", "values", "paths", "links", "chart comments"):
            self.assertGreater(counts[k], 0, k)

    def test_installed_hub_onboarding_cross_links(self):
        """The Azure runbook names the pack revision and the stop before an empty runner."""
        install = (ROOT / "docs/runbooks/azure-hub-install.md").read_text(
            encoding="utf-8"
        )
        self.assertIn("hub-customer", install)
        self.assertIn("0.1.33", install)
        self.assertIn("1.1.0", install)
        self.assertIn("no changes produced", install)
        self.assertIn("authorized infrastructure executor", install)
        prd = (ROOT / "docs/prd/hub-to-spoke-communication-prd.md").read_text(
            encoding="utf-8"
        )
        self.assertIn("hub-customer/skills/spoke-onboarding/SKILL.md", prd)
        self.assertNotIn("agent-packs:hub/skills/spoke-onboarding/SKILL.md", prd)
        acceptance = (ROOT / "fleet-template/docs/ACCEPTANCE.md").read_text(
            encoding="utf-8"
        )
        self.assertIn("spoke-onboarding", acceptance)
        teams = (ROOT / "docs/runbooks/spoke-teams-and-website.md").read_text(
            encoding="utf-8"
        )
        self.assertIn("spoke-onboarding", teams)
        self.assertIn("Catalog publication", teams)
        verification = (
            ROOT / "docs/skills/hub-agent/spoke-verification/SKILL.md"
        ).read_text(encoding="utf-8")
        self.assertIn("spoke-onboarding", verification)
        self.assertIn("personal DM", verification)

    def test_cli_exit_codes(self):
        ok = subprocess.run(
            [sys.executable, str(ROOT / "ci/doc_lint.py")],
            capture_output=True,
            text=True,
        )
        self.assertEqual(ok.returncode, 0, ok.stdout + ok.stderr)
        self.assertIn("doc lint ok", ok.stdout)
        with tempfile.TemporaryDirectory() as tmp:
            write(
                tmp,
                "docs/runbooks/azure-hub-install.md",
                "terraform output -raw nope\n",
            )
            bad = subprocess.run(
                [sys.executable, str(ROOT / "ci/doc_lint.py"), "--root", tmp],
                capture_output=True,
                text=True,
            )
        self.assertEqual(bad.returncode, 1)
        self.assertIn("nope", bad.stdout)


if __name__ == "__main__":
    unittest.main()
