"""Tenant packs keyed by customer as well as slug (issue: spoke slugs unique per hub)."""

from __future__ import annotations

import pathlib
import subprocess
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(HERE.parent))
from fleetlib import render, yamlio  # noqa: E402

FIX = ROOT / "tests" / "fixtures"
INPUTS, ANSWERS, PINS = (
    FIX / "fleet-inputs.example.json",
    FIX / "fleet-install.example.yaml",
    FIX / "fleet-pins.example.yaml",
)
GEN = HERE.parent / "new-fleet.py"
RELEASE = "v0.0.0-example"
SCHEMA = ROOT / "schemas/fleet-install-answers.v1.json"


def run(dest, *extra, inputs_path=INPUTS, answers_path=ANSWERS, pins_path=PINS):
    args = [
        sys.executable,
        str(GEN),
        str(dest),
        "--inputs",
        str(inputs_path),
        "--answers",
        str(answers_path),
        "--release",
        RELEASE,
        "--pins",
        str(pins_path),
        "--new-spokes",
        *extra,
    ]
    return subprocess.run(args, capture_output=True, text=True)


def pack_pin(name: str, digest_char: str) -> str:
    return (
        f'  {name}:\n    version: "0.3.0"\n'
        f"    image: acrax1example.azurecr.io/axle/packs/{name}@sha256:{digest_char * 64}\n"
    )


class TenantPackCustomerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.dir = self.tmp / "fleet"

    def answers_with_customer(self, customer: str | None) -> pathlib.Path:
        answers = yamlio.load_file(str(ANSWERS))
        if customer is None:
            answers.pop("customer", None)
        else:
            answers["customer"] = customer
        path = self.tmp / f"answers-{customer or 'none'}.yaml"
        path.write_text(yamlio.dumps(answers))
        return path

    def pins_with(self, *names: str) -> pathlib.Path:
        extra = "".join(pack_pin(n, "abcdef"[i % 6]) for i, n in enumerate(names))
        path = self.tmp / "pins.yaml"
        path.write_text(PINS.read_text().replace("packs:\n", "packs:\n" + extra, 1))
        return path

    def render(self, customer: str | None, *pack_names: str):
        dest = (
            self.tmp / f"fleet-{customer or 'legacy'}-{'-'.join(pack_names) or 'base'}"
        )
        r = run(
            dest,
            answers_path=self.answers_with_customer(customer),
            pins_path=self.pins_with(*pack_names) if pack_names else PINS,
        )
        return r, dest

    def test_answers_schema_accepts_an_optional_customer_id(self):
        from fleetlib import inputs

        answers = yamlio.load_file(str(ANSWERS))
        answers["customer"] = "tenant-a"
        path = self.tmp / "answers.yaml"
        path.write_text(yamlio.dumps(answers))
        loaded = inputs.load_answers(str(path), str(SCHEMA))
        self.assertEqual(loaded["customer"], "tenant-a")
        answers["customer"] = "Tenant-A"
        path.write_text(yamlio.dumps(answers))
        with self.assertRaises(inputs.InputError):
            inputs.load_answers(str(path), str(SCHEMA))

    def test_legacy_slug_only_keys_resolve_without_a_customer_id(self):
        r, dest = self.render(None, "tenants/example-tenant", "tenants/other-tenant")
        self.assertEqual(r.returncode, 0, r.stderr)
        packs = yamlio.load_file(str(dest / "versions.yaml"))["packs"]
        self.assertIn("tenants/example-tenant", packs)
        self.assertNotIn("tenants/other-tenant", packs)
        pack = yamlio.load_file(str(dest / "spokes/example-tenant/values.yaml"))["pack"]
        self.assertEqual(pack["name"], "tenant-example-tenant")
        self.assertIn("/axle/packs/tenants/example-tenant@sha256:", pack["image"])
        meta = yamlio.load_file(str(dest / ".axle-fleet.yaml"))["generated"]
        self.assertNotIn("customer", meta)

    def test_two_customers_with_the_same_spoke_slug_get_only_their_own_pack(self):
        packs = (
            "tenants/tenant-a/example-tenant",
            "tenants/tenant-b/example-tenant",
        )
        r, dest_a = self.render("tenant-a", *packs)
        self.assertEqual(r.returncode, 0, r.stderr)
        listed_a = yamlio.load_file(str(dest_a / "versions.yaml"))["packs"]
        self.assertIn("tenants/tenant-a/example-tenant", listed_a)
        self.assertNotIn("tenants/tenant-b/example-tenant", listed_a)
        pack_a = yamlio.load_file(str(dest_a / "spokes/example-tenant/values.yaml"))[
            "pack"
        ]
        self.assertIn(
            "/axle/packs/tenants/tenant-a/example-tenant@sha256:", pack_a["image"]
        )
        self.assertEqual(
            yamlio.load_file(str(dest_a / ".axle-fleet.yaml"))["generated"]["customer"],
            "tenant-a",
        )

        r, dest_b = self.render("tenant-b", *packs)
        self.assertEqual(r.returncode, 0, r.stderr)
        listed_b = yamlio.load_file(str(dest_b / "versions.yaml"))["packs"]
        self.assertIn("tenants/tenant-b/example-tenant", listed_b)
        self.assertNotIn("tenants/tenant-a/example-tenant", listed_b)
        pack_b = yamlio.load_file(str(dest_b / "spokes/example-tenant/values.yaml"))[
            "pack"
        ]
        self.assertIn(
            "/axle/packs/tenants/tenant-b/example-tenant@sha256:", pack_b["image"]
        )

    def test_customer_fleet_does_not_take_an_unbound_legacy_pack(self):
        r, dest = self.render(
            "tenant-a",
            "tenants/example-tenant",
            "tenants/tenant-b/example-tenant",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        packs = yamlio.load_file(str(dest / "versions.yaml"))["packs"]
        self.assertNotIn("tenants/example-tenant", packs)
        self.assertNotIn("tenants/tenant-b/example-tenant", packs)
        pack = yamlio.load_file(str(dest / "spokes/example-tenant/values.yaml"))["pack"]
        self.assertEqual(pack["name"], "spoke-base")

    def test_customer_fleet_takes_a_legacy_pack_bound_in_the_pins(self):
        pins = self.pins_with("tenants/example-tenant")
        pins.write_text(
            pins.read_text().replace(
                '  tenants/example-tenant:\n    version: "0.3.0"\n',
                '  tenants/example-tenant:\n    customer: tenant-a\n    version: "0.3.0"\n',
                1,
            )
        )
        dest = self.tmp / "fleet-bound-pins"
        r = run(
            dest,
            answers_path=self.answers_with_customer("tenant-a"),
            pins_path=pins,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        listed = yamlio.load_file(str(dest / "versions.yaml"))["packs"]
        self.assertIn("tenants/example-tenant", listed)
        pack = yamlio.load_file(str(dest / "spokes/example-tenant/values.yaml"))["pack"]
        self.assertIn("/axle/packs/tenants/example-tenant@sha256:", pack["image"])

    def test_customer_fleet_takes_a_legacy_pack_on_the_allowlist(self):
        answers = yamlio.load_file(str(ANSWERS))
        answers["customer"] = "tenant-a"
        answers["legacyTenantPacks"] = ["example-tenant"]
        answers_path = self.tmp / "answers-allow.yaml"
        answers_path.write_text(yamlio.dumps(answers))
        dest = self.tmp / "fleet-allowlist"
        r = run(
            dest,
            answers_path=answers_path,
            pins_path=self.pins_with("tenants/example-tenant"),
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        listed = yamlio.load_file(str(dest / "versions.yaml"))["packs"]
        self.assertIn("tenants/example-tenant", listed)
        pack = yamlio.load_file(str(dest / "spokes/example-tenant/values.yaml"))["pack"]
        self.assertIn("/axle/packs/tenants/example-tenant@sha256:", pack["image"])

    def test_customer_qualified_pack_wins_over_the_legacy_key(self):
        r, dest = self.render(
            "tenant-a",
            "tenants/example-tenant",
            "tenants/tenant-a/example-tenant",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        packs = yamlio.load_file(str(dest / "versions.yaml"))["packs"]
        self.assertIn("tenants/tenant-a/example-tenant", packs)
        self.assertNotIn("tenants/example-tenant", packs)
        pack = yamlio.load_file(str(dest / "spokes/example-tenant/values.yaml"))["pack"]
        self.assertIn(
            "/axle/packs/tenants/tenant-a/example-tenant@sha256:", pack["image"]
        )

    def test_without_a_customer_id_a_qualified_pack_is_not_selected_by_slug(self):
        r, dest = self.render(
            None,
            "tenants/tenant-a/example-tenant",
            "tenants/example-tenant",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        packs = yamlio.load_file(str(dest / "versions.yaml"))["packs"]
        self.assertIn("tenants/example-tenant", packs)
        self.assertNotIn("tenants/tenant-a/example-tenant", packs)

    def test_without_a_customer_id_a_three_segment_name_is_not_own(self):
        r, dest = self.render(None, "tenants/example-tenant/operations")
        self.assertEqual(r.returncode, 0, r.stderr)
        packs = yamlio.load_file(str(dest / "versions.yaml"))["packs"]
        self.assertNotIn("tenants/example-tenant/operations", packs)
        pack = yamlio.load_file(str(dest / "spokes/example-tenant/values.yaml"))["pack"]
        self.assertEqual(pack["name"], "spoke-base")

    def test_import_scripts_pass_the_fleet_customer_id(self):
        for rel in (
            "fleet-template/tools/install/import.sh",
            "fleet-template/tools/install/adopt.sh",
        ):
            text = (ROOT / rel).read_text()
            self.assertIn("--customer", text, rel)

    def test_own_pack_without_customer_keeps_slug_only_matching(self):
        class C:
            slugs = ["example-tenant"]
            customer = None
            p = {"packs": {"tenants/example-tenant": {}, "tenants/other-tenant": {}}}

        self.assertTrue(render.own_pack(C, "spoke-base"))
        self.assertTrue(render.own_pack(C, "tenants/example-tenant"))
        self.assertFalse(render.own_pack(C, "tenants/other-tenant"))
        self.assertFalse(render.own_pack(C, "tenants/example-tenant/operations"))
        self.assertFalse(render.own_pack(C, "tenants/tenant-a/example-tenant"))


if __name__ == "__main__":
    unittest.main()
