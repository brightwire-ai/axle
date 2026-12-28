"""tools/azure/preflight.py against a stub az: quota, sizes, family quota, Postgres HA, Entra P1, app names."""

import importlib.util
import json
import os
import stat
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

TOOL = Path(__file__).resolve().parents[1] / "preflight.py"
sys.path.insert(0, str(TOOL.parent))

spec = importlib.util.spec_from_file_location("preflight", TOOL)
preflight = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preflight)


def sku(name, zones, restricted=None):
    item = {
        "name": name,
        "resourceType": "virtualMachines",
        "locationInfo": [{"location": "eastus2", "zones": list(zones)}],
        "restrictions": [],
    }
    if restricted is not None:
        item["restrictions"] = [
            {
                "type": "Location",
                "restrictionInfo": {
                    "locations": ["eastus2"],
                    "zones": list(restricted),
                },
            }
        ]
    return item


def usage(name, limit):
    return {
        "name": {"value": name, "localizedValue": name},
        "limit": limit,
        "currentValue": 0,
    }


SMALL_SKUS = {
    "value": [
        sku("Standard_D2as_v5", ["1", "2"]),
        sku("Standard_E4as_v5", ["1", "2"]),
        sku("Standard_E4as_v6", ["1", "3"]),
    ]
}
SMALL_USAGE = [
    usage("cores", 24),
    usage("standardDAsv5Family", 10),
    usage("standardEAsv5Family", 10),
]


class EvaluateTest(unittest.TestCase):
    def test_small_on_a_healthy_subscription_prints_no_overrides(self):
        overrides, entra, blockers, _notes = preflight.evaluate(
            "small",
            "eastus2",
            SMALL_USAGE,
            SMALL_SKUS,
            {"value": [{"zoneRedundantHaSupported": True}]},
            {"value": [{"skuPartNumber": "SPE_E3"}]},
            [],
        )
        self.assertEqual(blockers, [])
        self.assertEqual(overrides, {})
        self.assertEqual(entra, {})

    def test_standard_family_quota_keeps_three_nodes_across_two_families(self):
        skus = {
            "value": [
                sku("Standard_D2as_v5", ["1", "2", "3"]),
                sku("Standard_E4as_v5", ["1", "2", "3"]),
                sku("Standard_E4as_v6", ["1", "3"]),
            ]
        }
        usages = [
            usage("cores", 30),
            usage("standardDAsv5Family", 10),
            usage("standardEAsv5Family", 10),
            usage("standardEAsv6Family", 10),
        ]
        overrides, _entra, blockers, notes = preflight.evaluate(
            "standard",
            "eastus2",
            usages,
            skus,
            {"zoneRedundantHaSupported": True},
            {"value": [{"skuPartNumber": "SPE_E3"}]},
            [],
        )
        self.assertEqual(blockers, [], notes)
        self.assertEqual(overrides["workload_node_count"], 2)
        self.assertEqual(
            overrides["workload_extra_pool"],
            {"vm_size": "Standard_E4as_v6", "node_count": 1, "zones": ["1", "3"]},
        )

    def test_a_missing_size_is_a_blocker(self):
        skus = {"value": [sku("Standard_D2as_v5", ["1", "2"])]}
        _o, _e, blockers, _n = preflight.evaluate(
            "small",
            "eastus2",
            SMALL_USAGE,
            skus,
            {},
            {"value": [{"skuPartNumber": "SPE_E3"}]},
            [],
        )
        self.assertTrue(any("Standard_E4as_v5" in b for b in blockers))

    def test_low_regional_cores_are_a_blocker(self):
        usages = [
            usage("cores", 10),
            usage("standardDAsv5Family", 10),
            usage("standardEAsv5Family", 10),
        ]
        _o, _e, blockers, _n = preflight.evaluate(
            "small",
            "eastus2",
            usages,
            SMALL_SKUS,
            {},
            {"value": [{"skuPartNumber": "AAD_PREMIUM"}]},
            [],
        )
        self.assertTrue(any(b.startswith("regional cores limit 10") for b in blockers))

    def test_offered_zones_and_ha_and_entra_become_tfvars(self):
        skus = {
            "value": [
                sku("Standard_D2as_v5", ["1", "2", "3"]),
                sku("Standard_E4as_v5", ["1", "2", "3"], restricted=["2"]),
            ]
        }
        usages = [
            usage("cores", 40),
            usage("standardDAsv5Family", 20),
            usage("standardEAsv5Family", 20),
        ]
        overrides, entra, blockers, _n = preflight.evaluate(
            "standard",
            "eastus2",
            usages,
            skus,
            {"value": [{"zoneRedundantHaSupported": False}]},
            {"value": [{"skuPartNumber": "O365_BUSINESS_PREMIUM"}]},
            ["Axle hub bot"],
        )
        self.assertEqual(blockers, [])
        self.assertEqual(overrides["workload_node_zones"], ["1", "3"])
        self.assertIs(overrides["postgres_ha_enabled"], False)
        self.assertIs(entra["entra_group_assignment_enabled"], False)
        self.assertEqual(entra["entra_display_name_prefix"], "Axle Azure")


class CliTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        stub = self.tmp / "az"
        stub.write_text(
            textwrap.dedent("""\
            #!/usr/bin/env python3
            import os, sys
            from pathlib import Path
            root = Path(os.environ["STUB_ROOT"])
            argv = sys.argv[1:]
            with (root / "calls.log").open("a") as fh:
                fh.write(" ".join(argv) + "\\n")
            joined = " ".join(argv)
            name = "quota.json" if argv[:2] == ["quota", "update"] else None
            if argv[:2] == ["account", "show"]:
                name = "account.json"
            elif argv[:2] == ["vm", "list-usage"]:
                name = "usage.json"
            elif argv[:1] == ["rest"] and "skus?" in joined:
                name = "skus.json"
            elif "subscribedSkus" in joined:
                name = "graph.json"
            elif argv[:2] == ["postgres", "flexible-server"]:
                name = "postgres.json"
            elif argv[:3] == ["ad", "app", "list"]:
                name = "apps.json"
            if name is None:
                sys.stderr.write("stub az: " + joined)
                sys.exit(2)
            sys.stdout.write((root / name).read_text())
            """)
        )
        stub.chmod(stub.stat().st_mode | stat.S_IEXEC)
        (self.tmp / "account.json").write_text(
            json.dumps({"id": "00000000-0000-0000-0000-000000000000"})
        )
        (self.tmp / "usage.json").write_text(
            json.dumps(
                [
                    usage("cores", 10),
                    usage("standardDAsv5Family", 10),
                    usage("standardEAsv5Family", 10),
                ]
            )
        )
        (self.tmp / "skus.json").write_text(json.dumps(SMALL_SKUS))
        (self.tmp / "postgres.json").write_text(
            json.dumps({"zoneRedundantHaSupported": True})
        )
        (self.tmp / "graph.json").write_text(
            json.dumps({"value": [{"skuPartNumber": "SPE_E3"}]})
        )
        (self.tmp / "apps.json").write_text("[]")
        (self.tmp / "quota.json").write_text("{}")
        (self.tmp / "calls.log").write_text("")

    def run_tool(self, *extra):
        env = dict(os.environ, STUB_ROOT=str(self.tmp))
        return subprocess.run(
            [
                sys.executable,
                str(TOOL),
                "--region",
                "eastus2",
                "--profile",
                "small",
                "--az",
                str(self.tmp / "az"),
                *extra,
            ],
            capture_output=True,
            text=True,
            env=env,
        )

    def test_fix_raises_regional_cores_and_then_exits_zero(self):
        blocked = self.run_tool()
        self.assertEqual(blocked.returncode, 1, blocked.stdout + blocked.stderr)
        self.assertIn("regional cores limit 10", blocked.stdout)
        fixed = self.run_tool("--fix")
        self.assertEqual(fixed.returncode, 0, fixed.stdout + fixed.stderr)
        calls = (self.tmp / "calls.log").read_text()
        self.assertIn("quota update", calls)
        self.assertIn("value=24", calls)
        self.assertIn("profile_overrides = {}", fixed.stdout)


if __name__ == "__main__":
    unittest.main()
