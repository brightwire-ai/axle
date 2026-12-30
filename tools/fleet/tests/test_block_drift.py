"""Generated-block drift on adopt (a fleet rendered by an older template).

The fleet's blocks are the install-day shape: gateway signing off, hub Pulse on the spoke profile,
spoke Pulse without docsBucket or serviceUrls. The adopted release's generator writes the current
blocks. Secret-like values in the report are redacted, and a block that assumes a missing vault
secret is reported and not applied.
"""

import importlib.util
import json
import pathlib
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(HERE.parent))
from fleetlib import blocks, drift, yamlio  # noqa: E402

FIX = ROOT / "tests" / "fixtures"
DRIFT = HERE.parent / "block-drift.py"
GEN = HERE.parent / "new-fleet.py"
RELEASE = "v0.0.0-example"
SECRET = "s3cr3t-value-never-printed"
SK = "sk-do-not-print-this-value"
PEM = "MIIBnotarealcertificate"


def render(dest: pathlib.Path) -> None:
    proc = subprocess.run(
        [
            sys.executable,
            str(GEN),
            str(dest),
            "--inputs",
            str(FIX / "fleet-inputs.example.json"),
            "--answers",
            str(FIX / "fleet-install.example.yaml"),
            "--release",
            RELEASE,
            "--pins",
            str(FIX / "fleet-pins.example.yaml"),
        ],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise AssertionError(proc.stderr or proc.stdout)


def age_older_blocks(fleet: pathlib.Path) -> None:
    """Rewrite three blocks to the shape an older template wrote on install day."""
    hub = fleet / "hub/values.yaml"
    text = hub.read_text()
    if text.count("publicKeyFromStore: true") != 1:
        raise AssertionError("expected one signing publicKeyFromStore: true")
    text = text.replace("publicKeyFromStore: true", "publicKeyFromStore: false", 1)
    marker = "# >>> axle-generated: install\n"
    planted = (
        f"apiToken: {SECRET}\n"
        f"skToken: {SK}\n"
        f'probeCert: "-----BEGIN CERTIFICATE----- {PEM} -----END CERTIFICATE-----"\n'
    )
    if marker not in text:
        raise AssertionError("hub values have no install block")
    hub.write_text(text.replace(marker, marker + planted, 1))

    pulse = fleet / "hub/pulse-values.yaml"
    ptext = pulse.read_text()
    if ptext.count("profile: hub") != 1:
        raise AssertionError("hub pulse has no single profile: hub")
    pulse.write_text(ptext.replace("profile: hub", "profile: spoke", 1))

    spoke = fleet / "spokes/example-tenant/pulse-values.yaml"
    stext = spoke.read_text()
    stext = stext.replace("    docsBucket: az://stax1example/example-tenant-docs\n", "")
    stext = stext.replace(
        "    serviceUrls:\n      boards: https://example-tenant-boards.axle.example.test\n",
        "",
    )
    if "docsBucket:" in stext or "serviceUrls:" in stext:
        raise AssertionError("spoke pulse still has the newer keys")
    spoke.write_text(stext)


def run_drift(fleet: pathlib.Path, *extra: str) -> subprocess.CompletedProcess[str]:
    report = fleet.parent / "block-drift.md"
    return subprocess.run(
        [
            sys.executable,
            str(DRIFT),
            str(fleet),
            "--pins",
            str(FIX / "fleet-pins.example.yaml"),
            "--release",
            RELEASE,
            "--report",
            str(report),
            "--no-vault",
            *extra,
        ],
        capture_output=True,
        text=True,
    )


class RedactTest(unittest.TestCase):
    def test_redacts_secret_like_values_and_keeps_names_and_digests(self):
        text = textwrap.dedent(
            f"""\
            apiToken: {SECRET}
            skToken: {SK}
            probeCert: "-----BEGIN CERTIFICATE----- {PEM} -----END CERTIFICATE-----"
            password: "hunter2"
            publicKeyFromStore: true
            remote: platform--governed-gateway--PUBLIC_KEY
            image: example.azurecr.io/axle/gateway@sha256:{"ab" * 32}
            """
        )
        out = drift.redact(text)
        for secret in (SECRET, SK, PEM, "hunter2"):
            self.assertNotIn(secret, out)
        self.assertIn("[redacted]", out)
        self.assertIn("publicKeyFromStore: true", out)
        self.assertIn("platform--governed-gateway--PUBLIC_KEY", out)
        self.assertIn("sha256:" + "ab" * 32, out)

    def test_release_field_is_rewritten_without_dumping_the_answers(self):
        text = (
            "schemaVersion: 1\nrelease: v0.0.0-example\nadmin:\n  group: hub-admins\n"
        )
        self.assertEqual(
            drift.rewrite_release(text, "v0.0.1-example"),
            text.replace("v0.0.0-example", "v0.0.1-example"),
        )
        self.assertEqual(drift.rewrite_release(text, "v0.0.0-example"), text)


class OlderTemplateDriftTest(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.fleet = self.tmp / "fleet"
        render(self.fleet)

    def test_replay_inputs_are_recorded(self):
        self.assertEqual(
            (self.fleet / ".axle-replay/inputs.json").read_text(),
            (FIX / "fleet-inputs.example.json").read_text(),
        )
        self.assertEqual(
            (self.fleet / ".axle-replay/answers.yaml").read_text(),
            (FIX / "fleet-install.example.yaml").read_text(),
        )

    def test_a_fresh_fleet_has_no_drift(self):
        proc = run_drift(self.fleet)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("No generated block differs", proc.stdout)
        self.assertFalse((self.fleet / ".axle-replay/block-drift.md").exists())

    def test_missing_public_key_is_reported_and_not_applied(self):
        age_older_blocks(self.fleet)
        proc = run_drift(self.fleet, "--apply")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        report = proc.stdout
        for secret in (SECRET, SK, PEM):
            self.assertNotIn(secret, report)
            self.assertNotIn(secret, proc.stderr)
        self.assertIn("[redacted]", report)
        self.assertIn("`hub/values.yaml` block `install`", report)
        self.assertIn("`hub/pulse-values.yaml` block `install`", report)
        self.assertIn(
            "`spokes/example-tenant/pulse-values.yaml` block `install`", report
        )
        self.assertIn("platform--governed-gateway--PUBLIC_KEY", report)
        self.assertIn("#### Not applied", report)
        self.assertIn("#### Applied", report)
        hub = (self.fleet / "hub/values.yaml").read_text()
        self.assertIn("publicKeyFromStore: false", hub)
        self.assertIn(SECRET, hub)  # held block stays, including the planted value
        pulse = yamlio.load_file(str(self.fleet / "hub/pulse-values.yaml"))
        self.assertEqual(pulse["pulse"]["profile"], "hub")
        spoke = yamlio.load_file(
            str(self.fleet / "spokes/example-tenant/pulse-values.yaml")
        )
        self.assertIn("docsBucket", spoke["pulse"]["config"])
        self.assertIn("boards", spoke["pulse"]["config"]["serviceUrls"])
        saved = (self.fleet / ".axle-replay/block-drift.md").read_text()
        for secret in (SECRET, SK, PEM):
            self.assertNotIn(secret, saved)

    def test_present_public_key_applies_the_signing_block(self):
        age_older_blocks(self.fleet)
        proc = run_drift(
            self.fleet,
            "--apply",
            "--present",
            "platform--governed-gateway--PUBLIC_KEY",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        for secret in (SECRET, SK, PEM):
            self.assertNotIn(secret, proc.stdout)
        hub = yamlio.loads(
            blocks.body_of((self.fleet / "hub/values.yaml").read_text(), "install")
        )
        self.assertEqual(
            hub["governedGateway"]["signing"],
            {"enabled": True, "publicKeyFromStore": True},
        )
        self.assertNotIn("apiToken", hub)
        self.assertNotIn(SECRET, (self.fleet / "hub/values.yaml").read_text())

    def test_missing_inputs_do_not_apply(self):
        age_older_blocks(self.fleet)
        shutil.rmtree(self.fleet / ".axle-replay")
        before = (self.fleet / "hub/pulse-values.yaml").read_text()
        proc = run_drift(self.fleet, "--apply")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("Drift was not computed", proc.stdout)
        self.assertEqual((self.fleet / "hub/pulse-values.yaml").read_text(), before)

    def test_apply_keeps_operator_planka_fields(self):
        hub_path = self.fleet / "hub/values.yaml"
        hub = yamlio.loads(blocks.body_of(hub_path.read_text(), "install"))
        hub["hubPlanka"] = {
            "enabled": True,
            "allowWrites": True,
            "humanWrites": True,
            "admins": [
                {
                    "email": "admin@example.test",
                    "subject": "operator-subject",
                    "plankaUserId": "1000000000000000001",
                }
            ],
        }
        filled, _found = blocks.fill(
            hub_path.read_text(),
            {"install": yamlio.dumps(hub)},
            "hub/values.yaml",
        )
        hub_path.write_text(filled)
        boards_path = self.fleet / "bootstrap/values/hub-boards.yaml"
        boards = yamlio.loads(blocks.body_of(boards_path.read_text(), "install"))
        boards["humanAdmins"]["apiKeys"] = True
        boards["projects"] = {
            "enabled": True,
            "items": [{"name": "Platform", "managers": ["main"]}],
        }
        filled, _found = blocks.fill(
            boards_path.read_text(),
            {"install": yamlio.dumps(boards)},
            "bootstrap/values/hub-boards.yaml",
        )
        boards_path.write_text(filled)
        proc = run_drift(self.fleet, "--apply")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("No generated block differs", proc.stdout)
        kept = yamlio.loads(blocks.body_of(hub_path.read_text(), "install"))
        self.assertEqual(kept["hubPlanka"]["allowWrites"], True)
        self.assertEqual(kept["hubPlanka"]["humanWrites"], True)
        self.assertEqual(kept["hubPlanka"]["admins"][0]["subject"], "operator-subject")
        kept_boards = yamlio.loads(blocks.body_of(boards_path.read_text(), "install"))
        self.assertIs(kept_boards["humanAdmins"]["apiKeys"], True)
        self.assertEqual(kept_boards["projects"]["items"][0]["name"], "Platform")

    def test_malformed_install_marker_fails_closed(self):
        spec = importlib.util.spec_from_file_location(
            "axle_block_drift_under_test", DRIFT
        )
        self.assertIsNotNone(spec)
        assert spec is not None and spec.loader is not None
        block_drift = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(block_drift)

        hub_path = self.fleet / "hub/values.yaml"
        boards_path = self.fleet / "bootstrap/values/hub-boards.yaml"

        # Normal: adopted file (markers removed) is left unseeded and stays adopted.
        orig_hub = hub_path.read_text()
        adopted_hub = orig_hub.replace("# >>> axle-generated: install\n", "").replace(
            "# <<< axle-generated: install\n", ""
        )
        hub_path.write_text(adopted_hub)
        seed_dest = self.tmp / "seed-adopted"
        block_drift.seed_preserved_values(str(self.fleet), str(seed_dest))
        self.assertFalse((seed_dest / "hub/values.yaml").exists())
        proc = run_drift(self.fleet, "--apply")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("markers were removed; left as it is", proc.stdout)

        # Malformed/unclosed marker in hub/values.yaml must fail closed.
        broken_hub = orig_hub.replace("# <<< axle-generated: install\n", "")
        hub_path.write_text(broken_hub)
        with self.assertRaises(drift.DriftError) as caught:
            block_drift.seed_preserved_values(
                str(self.fleet), str(self.tmp / "seed-bad-hub")
            )
        self.assertIn("never closed", str(caught.exception))
        proc = run_drift(self.fleet, "--apply")
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertIn("never closed", proc.stdout)
        self.assertEqual(hub_path.read_text(), broken_hub)

        # Restore hub and verify malformed/unclosed marker in bootstrap/values/hub-boards.yaml fails closed too.
        hub_path.write_text(orig_hub)
        broken_boards = boards_path.read_text().replace(
            "# <<< axle-generated: install\n", ""
        )
        boards_path.write_text(broken_boards)
        with self.assertRaises(drift.DriftError) as caught_boards:
            block_drift.seed_preserved_values(
                str(self.fleet), str(self.tmp / "seed-bad-boards")
            )
        self.assertIn("never closed", str(caught_boards.exception))
        proc = run_drift(self.fleet, "--apply")
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertIn("never closed", proc.stdout)
        self.assertEqual(boards_path.read_text(), broken_boards)

    def test_private_half_is_named_when_the_public_half_is_missing(self):
        age_older_blocks(self.fleet)
        proc = run_drift(
            self.fleet,
            "--apply",
            "--present",
            "platform--governed-gateway--SIGNING_KEY",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("platform--governed-gateway--PUBLIC_KEY", proc.stdout)
        self.assertIn("derives this public half", proc.stdout)
        self.assertIn("platform--governed-gateway--SIGNING_KEY", proc.stdout)
        self.assertIn(
            "publicKeyFromStore: false", (self.fleet / "hub/values.yaml").read_text()
        )

    def test_apply_keeps_higher_hub_and_spoke_pack_pins(self):
        pins_path = self.tmp / "lower-packs.yaml"
        lowered = (FIX / "fleet-pins.example.yaml").read_text()
        lowered = lowered.replace(
            'hub-customer:\n    version: "0.1.0"\n'
            "    image: acrax1example.azurecr.io/axle/packs/hub-customer@sha256:"
            + "1" * 63
            + "4",
            'hub-customer:\n    version: "0.0.9"\n'
            "    image: acrax1example.azurecr.io/axle/packs/hub-customer@sha256:"
            + "9" * 63
            + "0",
            1,
        )
        lowered = lowered.replace(
            'spoke-base:\n    version: "0.1.0"\n'
            "    image: acrax1example.azurecr.io/axle/packs/spoke-base@sha256:"
            + "d"
            * 64,
            'spoke-base:\n    version: "0.0.9"\n'
            "    image: acrax1example.azurecr.io/axle/packs/spoke-base@sha256:"
            + "8" * 63
            + "0",
            1,
        )
        lowered = lowered.replace("4" * 64, "a" * 63 + "f")
        pins_path.write_text(lowered)

        # Simulate adopt.sh: apply-pins.py --keep-newer-packs keeps higher fleet packs,
        # while moving other pins (control-api) to the release.
        notes_path = self.tmp / "apply-pins-notes.json"
        apply_proc = subprocess.run(
            [
                sys.executable,
                str(HERE.parent / "apply-pins.py"),
                str(self.fleet),
                "--pins",
                str(pins_path),
                "--release",
                "v0.0.1-example",
                "--keep-newer-packs",
                "--notes-file",
                str(notes_path),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(apply_proc.returncode, 0, apply_proc.stderr)
        notes = json.loads(notes_path.read_text())
        self.assertEqual(
            notes["kept_packs"],
            [
                {"name": "spoke-base", "kept": "0.1.0", "release": "0.0.9"},
                {"name": "hub-customer", "kept": "0.1.0", "release": "0.0.9"},
            ],
        )

        # Age a non-pack block so we prove genuine drift is still applied.
        pulse = self.fleet / "hub/pulse-values.yaml"
        pulse.write_text(pulse.read_text().replace("profile: hub", "profile: spoke", 1))

        # Run block-drift.py exactly the way adopt.sh invokes it.
        report = self.tmp / "block-drift.md"
        proc = subprocess.run(
            [
                sys.executable,
                str(DRIFT),
                str(self.fleet),
                "--pins",
                str(pins_path),
                "--release",
                "v0.0.1-example",
                "--report",
                str(report),
                "--no-vault",
                "--apply",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("kept-pack: hub-customer 0.1.0 (release has 0.0.9)", proc.stderr)
        self.assertIn("kept-pack: spoke-base 0.1.0 (release has 0.0.9)", proc.stderr)

        versions = yamlio.load_file(str(self.fleet / "versions.yaml"))
        self.assertEqual(versions["packs"]["hub-customer"]["version"], "0.1.0")
        self.assertTrue(
            versions["packs"]["hub-customer"]["image"].endswith("1" * 63 + "4")
        )
        self.assertEqual(versions["packs"]["spoke-base"]["version"], "0.1.0")
        self.assertTrue(versions["packs"]["spoke-base"]["image"].endswith("d" * 64))
        self.assertTrue(versions["images"]["control-api"].endswith("a" * 63 + "f"))

        agents = yamlio.load_file(str(self.fleet / "hub/agents-values.yaml"))
        self.assertEqual(agents["pack"]["version"], "0.1.0")
        self.assertTrue(agents["pack"]["image"].endswith("1" * 63 + "4"))

        spoke = yamlio.load_file(str(self.fleet / "spokes/example-tenant/values.yaml"))
        self.assertEqual(spoke["pack"]["version"], "0.1.0")
        self.assertTrue(spoke["pack"]["image"].endswith("d" * 64))

        pulse_after = yamlio.load_file(str(pulse))
        self.assertEqual(pulse_after["pulse"]["profile"], "hub")

        chk = subprocess.run(
            [
                sys.executable,
                str(self.fleet / "ci/pins_consistent.py"),
                "--root",
                str(self.fleet),
                "--strict",
                "--pins",
                str(pins_path),
                "--allow-newer-packs",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(chk.returncode, 0, chk.stdout + chk.stderr)

    def test_apply_keeps_higher_tenant_pack_pin(self):
        # Render a fleet that uses a tenant pack (tenants/example-tenant -> tenant-example-tenant).
        tenant_img_new = (
            "acrax1example.azurecr.io/axle/packs/tenants/example-tenant@sha256:"
            + "7" * 64
        )
        tenant_img_old = (
            "acrax1example.azurecr.io/axle/packs/tenants/example-tenant@sha256:"
            + "6" * 64
        )
        base_pins = (FIX / "fleet-pins.example.yaml").read_text()
        high_pins = self.tmp / "high-tenant.yaml"
        high_pins.write_text(
            base_pins
            + f'\n  tenants/example-tenant:\n    version: "0.2.0"\n    image: {tenant_img_new}\n'
        )
        low_pins = self.tmp / "low-tenant.yaml"
        low_pins.write_text(
            base_pins
            + f'\n  tenants/example-tenant:\n    version: "0.1.0"\n    image: {tenant_img_old}\n'
        )
        fleet = self.tmp / "tenant-fleet"
        gen = subprocess.run(
            [
                sys.executable,
                str(GEN),
                str(fleet),
                "--inputs",
                str(FIX / "fleet-inputs.example.json"),
                "--answers",
                str(FIX / "fleet-install.example.yaml"),
                "--release",
                RELEASE,
                "--pins",
                str(high_pins),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(gen.returncode, 0, gen.stderr)

        proc = subprocess.run(
            [
                sys.executable,
                str(DRIFT),
                str(fleet),
                "--pins",
                str(low_pins),
                "--release",
                RELEASE,
                "--no-vault",
                "--apply",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn(
            "kept-pack: tenants/example-tenant 0.2.0 (release has 0.1.0)", proc.stderr
        )
        versions = yamlio.load_file(str(fleet / "versions.yaml"))
        self.assertEqual(
            versions["packs"]["tenants/example-tenant"]["version"], "0.2.0"
        )
        self.assertEqual(
            versions["packs"]["tenants/example-tenant"]["image"], tenant_img_new
        )
        spoke = yamlio.load_file(str(fleet / "spokes/example-tenant/values.yaml"))
        self.assertEqual(spoke["pack"]["name"], "tenant-example-tenant")
        self.assertEqual(spoke["pack"]["version"], "0.2.0")
        self.assertEqual(spoke["pack"]["image"], tenant_img_new)

    def test_explicit_downgrade_applied_before_drift_stays_lower(self):
        pins_path = self.tmp / "downgrade-pins.yaml"
        lowered = (
            (FIX / "fleet-pins.example.yaml")
            .read_text()
            .replace(
                'hub-customer:\n    version: "0.1.0"\n'
                "    image: acrax1example.azurecr.io/axle/packs/hub-customer@sha256:"
                + "1" * 63
                + "4",
                'hub-customer:\n    version: "0.0.9"\n'
                "    image: acrax1example.azurecr.io/axle/packs/hub-customer@sha256:"
                + "9" * 63
                + "0",
                1,
            )
        )
        pins_path.write_text(lowered)

        apply_proc = subprocess.run(
            [
                sys.executable,
                str(HERE.parent / "apply-pins.py"),
                str(self.fleet),
                "--pins",
                str(pins_path),
                "--release",
                "v0.0.1-example",
                "--allow-downgrade",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(apply_proc.returncode, 0, apply_proc.stderr)

        proc = subprocess.run(
            [
                sys.executable,
                str(DRIFT),
                str(self.fleet),
                "--pins",
                str(pins_path),
                "--release",
                "v0.0.1-example",
                "--no-vault",
                "--apply",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("kept-pack:", proc.stderr)
        versions = yamlio.load_file(str(self.fleet / "versions.yaml"))
        self.assertEqual(versions["packs"]["hub-customer"]["version"], "0.0.9")
        agents = yamlio.load_file(str(self.fleet / "hub/agents-values.yaml"))
        self.assertEqual(agents["pack"]["version"], "0.0.9")

    def test_same_version_digest_change_and_upgrade_still_apply(self):
        pins_path = self.tmp / "upgrade-pins.yaml"
        updated = (FIX / "fleet-pins.example.yaml").read_text()
        updated = updated.replace(
            'hub-customer:\n    version: "0.1.0"\n'
            "    image: acrax1example.azurecr.io/axle/packs/hub-customer@sha256:"
            + "1" * 63
            + "4",
            'hub-customer:\n    version: "0.2.0"\n'
            "    image: acrax1example.azurecr.io/axle/packs/hub-customer@sha256:"
            + "7"
            * 64,
            1,
        )
        updated = updated.replace(
            'spoke-base:\n    version: "0.1.0"\n'
            "    image: acrax1example.azurecr.io/axle/packs/spoke-base@sha256:"
            + "d"
            * 64,
            'spoke-base:\n    version: "0.1.0"\n'
            "    image: acrax1example.azurecr.io/axle/packs/spoke-base@sha256:"
            + "c"
            * 64,
            1,
        )
        pins_path.write_text(updated)

        proc = subprocess.run(
            [
                sys.executable,
                str(DRIFT),
                str(self.fleet),
                "--pins",
                str(pins_path),
                "--release",
                RELEASE,
                "--no-vault",
                "--apply",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("kept-pack:", proc.stderr)
        versions = yamlio.load_file(str(self.fleet / "versions.yaml"))
        self.assertEqual(versions["packs"]["hub-customer"]["version"], "0.2.0")
        self.assertTrue(versions["packs"]["hub-customer"]["image"].endswith("7" * 64))
        self.assertEqual(versions["packs"]["spoke-base"]["version"], "0.1.0")
        self.assertTrue(versions["packs"]["spoke-base"]["image"].endswith("c" * 64))

    def test_keep_newer_fleet_packs_guards_edge_cases(self):
        spec = importlib.util.spec_from_file_location(
            "axle_block_drift_keep_test", DRIFT
        )
        self.assertIsNotNone(spec)
        assert spec is not None and spec.loader is not None
        block_drift = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(block_drift)

        work = self.tmp / "edge-work"
        work.mkdir()

        # @ACR@ placeholder pin keeps the resolved fleet image when fleet version is higher.
        acr_pins = self.tmp / "acr-pins.yaml"
        acr_pins.write_text(
            textwrap.dedent(
                f"""\
                axle:
                  registry: @ACR@/charts
                  charts: {{}}
                modules: {{}}
                images: {{}}
                packs:
                  hub-customer:
                    version: "0.0.9"
                    image: @ACR@/packs/hub-customer@sha256:{"9" * 64}
                  spoke-base:
                    version: "0.1.0"
                    image: @ACR@/packs/spoke-base@sha256:{"8" * 64}
                  hub:
                    version: "0.1.0"
                    image: @ACR@/packs/hub@sha256:{"7" * 64}
                """
            )
        )
        versions_path = self.fleet / "versions.yaml"
        orig_versions = versions_path.read_text()
        versions_path.write_text(
            textwrap.dedent(
                f"""\
                packs:
                  hub-customer:
                    version: "0.1.0"
                    image: acrax1example.azurecr.io/axle/packs/hub-customer@sha256:{"1" * 64}
                  spoke-base:
                    version: "0.2.0"
                    image: acrax1example.azurecr.io/axle/packs/other-pack@sha256:{"2" * 64}
                  hub:
                    version: "0.2.0-dev.1"
                    image: acrax1example.azurecr.io/axle/packs/hub@sha256:{"3" * 64}
                """
            )
        )
        effective, kept = block_drift.keep_newer_fleet_packs(
            str(self.fleet), str(acr_pins), str(work)
        )
        self.assertNotEqual(effective, str(acr_pins))
        self.assertEqual(
            kept,
            [{"name": "hub-customer", "kept": "0.1.0", "release": "0.0.9"}],
        )
        doc = yamlio.load_file(effective)
        self.assertEqual(doc["packs"]["hub-customer"]["version"], "0.1.0")
        self.assertTrue(doc["packs"]["hub-customer"]["image"].endswith("1" * 64))
        # Mismatched repo and non-semver version are not overridden.
        self.assertEqual(doc["packs"]["spoke-base"]["version"], "0.1.0")
        self.assertEqual(doc["packs"]["hub"]["version"], "0.1.0")
        self.assertEqual(doc["axle"]["registry"], "@ACR@/charts")

        # Malformed versions.yaml fails closed.
        versions_path.write_text("packs: [\n")
        proc = subprocess.run(
            [
                sys.executable,
                str(DRIFT),
                str(self.fleet),
                "--pins",
                str(FIX / "fleet-pins.example.yaml"),
                "--release",
                RELEASE,
                "--no-vault",
                "--apply",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertEqual(versions_path.read_text(), "packs: [\n")
        versions_path.write_text(orig_versions)


class TeamsAdoptionDriftTest(unittest.TestCase):
    """Release adoption must not write open Teams defaults onto an existing spoke."""

    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.fleet = self.tmp / "fleet"
        self.answers = self.tmp / "install.yaml"
        self.answers.write_text(
            (FIX / "fleet-install.example.yaml")
            .read_text()
            .replace(
                "    modules: [planka, rag-api]\n",
                "    modules: [planka, rag-api]\n    teams: true\n",
            )
        )
        inputs = json.loads((FIX / "fleet-inputs.example.json").read_text())
        inputs["teams_manifest_inputs"]["value"] = {
            "example-tenant": {"botId": "b0", "validDomains": ["x"]}
        }
        self.inputs_path = self.tmp / "inputs.json"
        self.inputs_path.write_text(json.dumps(inputs))
        proc = subprocess.run(
            [
                sys.executable,
                str(GEN),
                str(self.fleet),
                "--inputs",
                str(self.inputs_path),
                "--answers",
                str(self.answers),
                "--release",
                RELEASE,
                "--pins",
                str(FIX / "fleet-pins.example.yaml"),
                "--new-spokes",
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def _spoke_msteams(self):
        values = yamlio.loads(
            blocks.body_of(
                (self.fleet / "spokes/example-tenant/values.yaml").read_text(),
                "install",
            )
        )
        return values["gateway"]["baseConfigOverrides"]["channels"]["msteams"]

    def test_adoption_keeps_an_existing_restricted_teams_spoke(self):
        path = self.fleet / "spokes/example-tenant/values.yaml"
        values = yamlio.loads(blocks.body_of(path.read_text(), "install"))
        ms = values["gateway"]["baseConfigOverrides"]["channels"]["msteams"]
        for key in ("dmPolicy", "allowFrom", "groupPolicy", "groupAllowFrom"):
            self.assertIn(key, ms)
            del ms[key]
        filled, _found = blocks.fill(
            path.read_text(), {"install": yamlio.dumps(values)}, str(path)
        )
        path.write_text(filled)
        proc = run_drift(self.fleet, "--apply")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        kept = self._spoke_msteams()
        for key in ("dmPolicy", "allowFrom", "groupPolicy", "groupAllowFrom"):
            self.assertNotIn(key, kept)

    def test_old_drift_tool_does_not_widen_an_existing_teams_spoke(self):
        # Existing fleets adopt with their vendored block-drift.py, which seeds
        # only hub and boards files. The new generator must fail closed on its own.
        path = self.fleet / "spokes/example-tenant/values.yaml"
        values = yamlio.loads(blocks.body_of(path.read_text(), "install"))
        ms = values["gateway"]["baseConfigOverrides"]["channels"]["msteams"]
        for key in ("dmPolicy", "allowFrom", "groupPolicy", "groupAllowFrom"):
            ms.pop(key, None)
        filled, _found = blocks.fill(
            path.read_text(), {"install": yamlio.dumps(values)}, str(path)
        )
        path.write_text(filled)
        dest = self.tmp / "old-desired"
        proc = subprocess.run(
            [
                sys.executable,
                str(HERE / "fixtures" / "old-block-drift-call.py"),
                str(self.fleet),
                str(dest),
                "--inputs",
                str(self.inputs_path),
                "--answers",
                str(self.answers),
                "--pins",
                str(FIX / "fleet-pins.example.yaml"),
                "--release",
                RELEASE,
                "--generator",
                str(ROOT),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        desired = yamlio.loads(
            blocks.body_of(
                (dest / "spokes/example-tenant/values.yaml").read_text(),
                "install",
            )
        )
        desired_ms = desired["gateway"]["baseConfigOverrides"]["channels"]["msteams"]
        for key in ("dmPolicy", "allowFrom", "groupPolicy", "groupAllowFrom"):
            self.assertNotIn(key, desired_ms)
        filled, _found = blocks.fill(
            path.read_text(), {"install": yamlio.dumps(desired)}, str(path)
        )
        path.write_text(filled)
        kept = self._spoke_msteams()
        for key in ("dmPolicy", "allowFrom", "groupPolicy", "groupAllowFrom"):
            self.assertNotIn(key, kept)


class AdoptedSpokePlankaDriftTest(unittest.TestCase):
    """An adopted spoke with Planka identities must still adopt a release."""

    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.fleet = self.tmp / "fleet"
        inputs = json.loads((FIX / "fleet-inputs.example.json").read_text())
        inputs["mcp_server_tenants"]["value"] = {"planka": ["example-tenant"]}
        inputs_path = self.tmp / "inputs.json"
        inputs_path.write_text(json.dumps(inputs))
        proc = subprocess.run(
            [
                sys.executable,
                str(GEN),
                str(self.fleet),
                "--inputs",
                str(inputs_path),
                "--answers",
                str(FIX / "fleet-install.example.yaml"),
                "--release",
                RELEASE,
                "--pins",
                str(FIX / "fleet-pins.example.yaml"),
            ],
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_adoption_succeeds_for_an_adopted_spoke_with_planka_identities(self):
        modules = yamlio.loads(
            blocks.body_of(
                (self.fleet / "spokes/example-tenant/modules.yaml").read_text(),
                "modules",
            )
        )
        planka = next(e for e in modules["modules"] if e.get("name") == "planka")
        self.assertEqual(
            (planka.get("values") or {}).get("identities"),
            {"enabled": True, "personas": ["main"]},
        )
        values_path = self.fleet / "spokes/example-tenant/values.yaml"
        adopted = (
            values_path.read_text()
            .replace("# >>> axle-generated: install\n", "")
            .replace("# <<< axle-generated: install\n", "")
        )
        values_path.write_text(adopted)
        proc = run_drift(self.fleet, "--apply")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertNotIn("duplicate", (proc.stdout + proc.stderr).lower())
        self.assertEqual(values_path.read_text(), adopted)


if __name__ == "__main__":
    unittest.main()
