"""tools/azure/foundry-quota.py (plan unit A10): the Foundry quota preflight on a plan, against the default quota of a new
eastus2 subscription (Usages API 2024-10-01, read on two new subscriptions 2026-10-26)."""

import json
import pathlib
import stat
import subprocess
import sys
import tempfile
import unittest

TOOL = pathlib.Path(__file__).resolve().parents[1] / "foundry-quota.py"

# The default quota of a new subscription (limit in thousands of tokens per minute; 0 = none).
DEFAULT_QUOTA = {
    "OpenAI.DataZoneStandard.gpt-5.4-mini": 200,
    "OpenAI.GlobalStandard.gpt-5-mini": 500,
    "OpenAI.Standard.gpt4.1": 50,
    "OpenAI.Standard.gpt4.1-mini": 200,
    "OpenAI.GlobalStandard.gpt4.1-mini": 200,
    "OpenAI.Standard.gpt-4o": 50,
    "OpenAI.Standard.gpt-4o-mini": 200,
    "OpenAI.Standard.text-embedding-3-large": 350,
    "OpenAI.Standard.text-embedding-3-small": 1000,
    "OpenAI.DataZoneStandard.gpt-4o-transcribe": 400,
    "AIServices.GlobalStandard.Cohere-Rerank-V4-Fast": 20,
    "AIServices.GlobalStandard.Cohere-Rerank-V4-Pro": 20,
    "AIServices.GlobalStandard.Cohere-Embed-V5": 20,
    "OpenAI.DataZoneStandard.gpt-6-sol": 0,
    "OpenAI.DataZoneStandard.gpt-5.6-terra": 0,
    "OpenAI.DataZoneStandard.gpt-5.6-luna": 0,
    "OpenAI.DataZoneStandard.text-embedding-3-large": 0,
    "OpenAI.DataZoneStandard.gpt-4o": 0,
}


def usages(overrides=None, used=None):
    q = dict(DEFAULT_QUOTA, **(overrides or {}))
    return {
        "value": [
            {
                "name": {"value": n, "localizedValue": n},
                "limit": v,
                "currentValue": (used or {}).get(n, 0),
                "unit": "Count",
            }
            for n, v in q.items()
        ]
    }


def deployment(name, model, version, sku, cap, fmt="OpenAI", actions=("create",)):
    return {
        "address": f'module.foundry.azurerm_cognitive_deployment.this["{name}"]',
        "type": "azurerm_cognitive_deployment",
        "index": name,
        "change": {
            "actions": list(actions),
            "after": None
            if actions == ("delete",)
            else {
                "name": name,
                "model": [{"format": fmt, "name": model, "version": version}],
                "sku": [{"name": sku, "capacity": cap}],
            },
        },
    }


BOOTSTRAP = [
    deployment("gpt-5.4-mini", "gpt-5.4-mini", "2026-03-17", "DataZoneStandard", 200),
    deployment("gpt-4.1", "gpt-4.1", "2025-04-14", "Standard", 50),
    deployment("gpt-4.1-mini", "gpt-4.1-mini", "2025-04-14", "Standard", 200),
    deployment(
        "text-embedding-3-large", "text-embedding-3-large", "1", "Standard", 350
    ),
    deployment(
        "gpt-4o-transcribe", "gpt-4o-transcribe", "2025-03-20", "DataZoneStandard", 400
    ),
    deployment(
        "cohere-rerank-v4-fast",
        "Cohere-rerank-v4.0-fast",
        "1",
        "GlobalStandard",
        20,
        fmt="Cohere",
    ),
]
PROFILE = [
    deployment("gpt-6-sol", "gpt-6-sol", "2026-09-22", "DataZoneStandard", 100),
    deployment("gpt-5.6-terra", "gpt-5.6-terra", "2026-07-09", "DataZoneStandard", 50),
    deployment("gpt-5.6-luna", "gpt-5.6-luna", "2026-07-09", "DataZoneStandard", 100),
    deployment(
        "text-embedding-3-large", "text-embedding-3-large", "1", "DataZoneStandard", 150
    ),
]


class FoundryQuotaTest(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())

    def run_tool(self, changes, use=None, *extra):
        plan = {
            "variables": {
                "subscription_id": {"value": "00000000-0000-0000-0000-000000000000"},
                "location": {"value": "eastus2"},
            },
            "resource_changes": [
                {
                    "type": "azurerm_resource_group",
                    "change": {"actions": ["create"], "after": {}},
                }
            ]
            + changes,
        }
        (self.tmp / "plan.json").write_text(json.dumps(plan))
        args = [
            sys.executable,
            str(TOOL),
            "--plan",
            str(self.tmp / "plan.json"),
            "--report",
            str(self.tmp / "r.md"),
        ]
        if use is not False:
            (self.tmp / "usages.json").write_text(json.dumps(use or usages()))
            args += ["--usages-file", str(self.tmp / "usages.json")]
        return subprocess.run(args + list(extra), capture_output=True, text=True)

    def test_bootstrap_catalog_fits_a_new_subscription(self):
        r = self.run_tool(BOOTSTRAP)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("0 FAIL, 0 WARN, 6 ok", r.stdout)
        self.assertIn(
            "| gpt-4.1 | gpt-4.1 2025-04-14 | Standard | 50 | OpenAI.Standard.gpt4.1 | ok |",
            r.stdout,
        )
        self.assertIn(
            "| cohere-rerank-v4-fast | Cohere-rerank-v4.0-fast 1 | GlobalStandard | 20 | AIServices.GlobalStandard.Cohere-Rerank-V4-Fast | ok |",
            r.stdout,
        )
        self.assertEqual((self.tmp / "r.md").read_text(), r.stdout)

    def test_profile_catalog_names_every_zero_quota_model(self):
        r = self.run_tool(PROFILE)
        self.assertEqual(r.returncode, 1)
        for n in (
            "gpt-6-sol",
            "gpt-5.6-terra",
            "gpt-5.6-luna",
            "text-embedding-3-large",
        ):
            self.assertRegex(
                r.stdout,
                rf"\| {n} \| .* \| FAIL \| quota is 0: request \d+K TPM of OpenAI\.DataZoneStandard\.{n} at https://aka\.ms/oai/stuquotarequest \|",
            )

    def test_capacity_against_limit_and_what_is_left(self):
        r = self.run_tool(
            [
                deployment("gpt-4.1", "gpt-4.1", "2025-04-14", "Standard", 80),
                deployment(
                    "gpt-4.1-mini", "gpt-4.1-mini", "2025-04-14", "Standard", 150
                ),
                deployment("o9", "o9-preview", "1", "Standard", 10),
            ],
            usages(used={"OpenAI.Standard.gpt4.1-mini": 100}),
        )
        self.assertEqual(r.returncode, 1)
        self.assertIn(
            "| gpt-4.1 | gpt-4.1 2025-04-14 | Standard | 80 | OpenAI.Standard.gpt4.1 | FAIL | capacity 80 is above the limit 50",
            r.stdout,
        )
        self.assertIn(
            "| WARN | 100 left of 200 (this subscription's existing deployments count as in use) |",
            r.stdout,
        )
        self.assertIn(
            "| o9 | o9-preview 1 | Standard | 10 | - | WARN | no quota row", r.stdout
        )

    def test_deleted_deployments_and_empty_plans(self):
        r = self.run_tool(
            [
                deployment(
                    "gpt-6-sol",
                    "gpt-6-sol",
                    "2026-09-22",
                    "DataZoneStandard",
                    100,
                    actions=("delete",),
                )
            ]
        )
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertIn("no Foundry deployment", r.stdout)

    def test_reads_the_usages_api_with_az_and_follows_next_link(self):
        page2 = {"value": usages()["value"][5:]}
        page1 = {
            "value": usages()["value"][:5],
            "nextLink": "https://management.azure.com/next?page=2",
        }
        (self.tmp / "p1.json").write_text(json.dumps(page1))
        (self.tmp / "p2.json").write_text(json.dumps(page2))
        stub = self.tmp / "az"
        stub.write_text(f"""#!/usr/bin/env python3
import sys
url = sys.argv[sys.argv.index("--url") + 1]
open("{self.tmp}/calls.log", "a").write(" ".join(sys.argv[1:]) + "\\n")
sys.stdout.write(open("{self.tmp}/p2.json" if "page=2" in url else "{self.tmp}/p1.json").read())
""")
        stub.chmod(stub.stat().st_mode | stat.S_IEXEC)
        r = self.run_tool(BOOTSTRAP, False, "--az", str(stub))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        calls = (self.tmp / "calls.log").read_text().splitlines()
        self.assertEqual(len(calls), 2)
        self.assertIn(
            "/subscriptions/00000000-0000-0000-0000-000000000000/providers/Microsoft.CognitiveServices/locations/eastus2/usages?api-version=2024-10-01",
            calls[0],
        )

    def test_commands_print_the_admin_line_and_the_import(self):
        account = (
            "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform"
            "/providers/Microsoft.CognitiveServices/accounts/ai-ax1-abcd1234"
        )
        create = deployment(
            "text-embedding-3-large", "text-embedding-3-large", "1", "Standard", 350
        )
        create["change"]["after"]["cognitive_account_id"] = account
        create["change"]["after"]["version_upgrade_option"] = "NoAutoUpgrade"
        create["change"]["after"]["rai_policy_name"] = "Microsoft.DefaultV2"
        update = deployment(
            "gpt-4.1", "gpt-4.1", "2025-04-14", "Standard", 50, actions=("update",)
        )
        update["change"]["after"]["cognitive_account_id"] = account
        plan = {"resource_changes": [create, update]}
        (self.tmp / "plan.json").write_text(json.dumps(plan))
        r = subprocess.run(
            [
                sys.executable,
                str(TOOL),
                "--plan",
                str(self.tmp / "plan.json"),
                "--commands",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn(
            "ADMIN:\naz cognitiveservices account deployment create -g rg-ax1-platform -n ai-ax1-abcd1234 "
            "--deployment-name text-embedding-3-large --model-format OpenAI --model-name text-embedding-3-large "
            "--model-version 1 --sku-name Standard --sku-capacity 350 --version-upgrade-option NoAutoUpgrade "
            "--rai-policy-name Microsoft.DefaultV2\n",
            r.stdout,
        )
        self.assertIn(
            f"IMPORT:\nterraform import '{create['address']}' {account}/deployments/text-embedding-3-large\n",
            r.stdout,
        )
        self.assertNotIn("gpt-4.1", r.stdout)
        bare = deployment("gpt-4.1", "gpt-4.1", "2025-04-14", "Standard", 50)
        (self.tmp / "plan.json").write_text(json.dumps({"resource_changes": [bare]}))
        r = subprocess.run(
            [
                sys.executable,
                str(TOOL),
                "--plan",
                str(self.tmp / "plan.json"),
                "--commands",
            ],
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("cognitive_account_id", r.stderr)


if __name__ == "__main__":
    unittest.main()
