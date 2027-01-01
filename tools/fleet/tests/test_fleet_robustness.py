"""Format checks, contained writes, and Azure spoke-values schema for the fleet tools."""

from __future__ import annotations

import json
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(HERE.parent))
from fleetlib import inputs, render, yamlio  # noqa: E402

FIX = ROOT / "tests" / "fixtures"
INPUTS, ANSWERS, PINS = (
    FIX / "fleet-inputs.example.json",
    FIX / "fleet-install.example.yaml",
    FIX / "fleet-pins.example.yaml",
)
GEN = HERE.parent / "new-fleet.py"
APPLY = HERE.parent / "apply-pins.py"
SCHEMA = ROOT / "schemas" / "spoke-values.schema.json"
ANSWERS_SCHEMA = ROOT / "schemas" / "fleet-install-answers.v1.json"
RELEASE = "v0.0.0-example"


def run_gen(dest, *extra, inputs_path=INPUTS):
    return subprocess.run(
        [
            sys.executable,
            str(GEN),
            str(dest),
            "--inputs",
            str(inputs_path),
            "--answers",
            str(ANSWERS),
            "--release",
            RELEASE,
            "--pins",
            str(PINS),
            "--new-spokes",
            *extra,
        ],
        capture_output=True,
        text=True,
    )


class OutputFormatTest(unittest.TestCase):
    def edited(self, mutate):
        data = json.loads(INPUTS.read_text())
        mutate(data)
        path = pathlib.Path(tempfile.mkdtemp(), "fleet-inputs.json")
        self.addCleanup(shutil.rmtree, path.parent, True)
        path.write_text(json.dumps(data))
        return path

    def test_fixture_outputs_are_accepted(self):
        out = inputs.load_outputs(str(INPUTS))
        self.assertEqual(out["name_prefix"], "ax1")
        self.assertIn("BEGIN CERTIFICATE", out["postgres_ca_bundle"])

    def test_newline_in_a_hostname_is_refused(self):
        def mutate(data):
            data["hub_hostname"]["value"] = "hub.example.test\nprofile: injected"

        with self.assertRaises(inputs.InputError) as caught:
            inputs.load_outputs(str(self.edited(mutate)))
        self.assertIn("hub_hostname", str(caught.exception))
        self.assertIn("newline", str(caught.exception).lower())

    def test_character_outside_the_expected_pattern_is_refused(self):
        def mutate(data):
            data["cluster_name"]["value"] = "aks-ax1\x00hidden"

        with self.assertRaises(inputs.InputError) as caught:
            inputs.load_outputs(str(self.edited(mutate)))
        self.assertIn("cluster_name", str(caught.exception))

    def test_ca_bundle_newlines_are_accepted(self):
        def mutate(data):
            data["postgres_ca_bundle"]["value"] = (
                "-----BEGIN CERTIFICATE-----\n"
                "MIIBplaceholderCAbundleForTestsOnlyNotARealCertificate0000000000\n"
                "-----END CERTIFICATE-----\n"
            )

        out = inputs.load_outputs(str(self.edited(mutate)))
        self.assertTrue(out["postgres_ca_bundle"].startswith("-----BEGIN"))

    def test_two_certificate_bundle_is_accepted(self):
        bundle = (
            "-----BEGIN CERTIFICATE-----\n"
            "MIIBplaceholderCAbundleForTestsOnlyNotARealCertificate0000000001\n"
            "-----END CERTIFICATE-----\n"
            "-----BEGIN CERTIFICATE-----\n"
            "MIIBplaceholderCAbundleForTestsOnlyNotARealCertificate0000000002\n"
            "-----END CERTIFICATE-----\n"
        )

        def mutate(data):
            data["postgres_ca_bundle"]["value"] = bundle
            data["mysql_ca_bundle"]["value"] = bundle.replace(
                "0000000001", "0000000003"
            ).replace("0000000002", "0000000004")

        out = inputs.load_outputs(str(self.edited(mutate)))
        self.assertEqual(out["postgres_ca_bundle"].count("BEGIN CERTIFICATE"), 2)
        self.assertEqual(out["mysql_ca_bundle"].count("BEGIN CERTIFICATE"), 2)

    def test_two_certificate_bundle_with_a_blank_separator_is_accepted(self):
        def mutate(data):
            data["postgres_ca_bundle"]["value"] = (
                "-----BEGIN CERTIFICATE-----\n"
                "MIIBplaceholderCAbundleForTestsOnlyNotARealCertificate0000000001\n"
                "-----END CERTIFICATE-----\n"
                "\n"
                "-----BEGIN CERTIFICATE-----\n"
                "MIIBplaceholderCAbundleForTestsOnlyNotARealCertificate0000000002\n"
                "-----END CERTIFICATE-----\n"
            )

        out = inputs.load_outputs(str(self.edited(mutate)))
        self.assertEqual(out["postgres_ca_bundle"].count("BEGIN CERTIFICATE"), 2)

    def test_two_certificate_bundle_with_trailing_text_is_refused(self):
        def mutate(data):
            data["postgres_ca_bundle"]["value"] = (
                "-----BEGIN CERTIFICATE-----\n"
                "MIIBplaceholderCAbundleForTestsOnlyNotARealCertificate0000000001\n"
                "-----END CERTIFICATE-----\n"
                "-----BEGIN CERTIFICATE-----\n"
                "MIIBplaceholderCAbundleForTestsOnlyNotARealCertificate0000000002\n"
                "-----END CERTIFICATE-----\n"
                "extra: true\n"
            )

        with self.assertRaises(inputs.InputError) as caught:
            inputs.load_outputs(str(self.edited(mutate)))
        self.assertIn("postgres_ca_bundle", str(caught.exception))

    def test_private_key_block_in_a_ca_bundle_is_refused(self):
        def mutate(data):
            data["postgres_ca_bundle"]["value"] = (
                "-----BEGIN PRIVATE KEY-----\n"
                "MIIBplaceholderPrivateKeyForTestsOnlyNotARealKey000000000000\n"
                "-----END PRIVATE KEY-----\n"
            )

        with self.assertRaises(inputs.InputError) as caught:
            inputs.load_outputs(str(self.edited(mutate)))
        self.assertIn("postgres_ca_bundle", str(caught.exception))

    def test_ca_bundle_with_a_non_pem_line_is_refused(self):
        def mutate(data):
            data["postgres_ca_bundle"]["value"] = (
                "-----BEGIN CERTIFICATE-----\n"
                "not a pem body: injected\n"
                "-----END CERTIFICATE-----\n"
            )

        with self.assertRaises(inputs.InputError) as caught:
            inputs.load_outputs(str(self.edited(mutate)))
        self.assertIn("postgres_ca_bundle", str(caught.exception))

    def test_generator_refuses_outputs_before_writing_yaml(self):
        dest = pathlib.Path(tempfile.mkdtemp()) / "fleet"
        self.addCleanup(shutil.rmtree, dest.parent, True)
        path = self.edited(
            lambda data: data["hub_hostname"].__setitem__(
                "value", "hub.example.test\nextra: true"
            )
        )
        result = run_gen(dest, inputs_path=path)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("hub_hostname", result.stderr)
        self.assertFalse((dest / "hub" / "values.yaml").exists())

    def test_yaml_writer_quotes_values_outside_the_plain_pattern(self):
        dumped = yamlio.dumps({"host": "hub.example.test: injected"})
        self.assertEqual(yamlio.loads(dumped), {"host": "hub.example.test: injected"})
        self.assertNotIn("\ninjected", dumped)


class ContainedWriteTest(unittest.TestCase):
    def setUp(self):
        self.work = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.work, True)
        self.fleet = self.work / "fleet"
        result = run_gen(self.fleet)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_generator_refuses_to_write_through_a_symlink(self):
        target = self.fleet / "spokes" / "example-tenant" / "values.yaml"
        outside = self.work / "outside.yaml"
        outside.write_text(target.read_text().replace("standard", "lite", 1))
        before = outside.read_text()
        target.unlink()
        target.symlink_to(outside)
        result = run_gen(self.fleet)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("symlink", result.stderr.lower())
        self.assertEqual(outside.read_text(), before)
        self.assertTrue(target.is_symlink())

    def test_generator_refuses_a_parent_symlink_that_leaves_the_checkout(self):
        outside = self.work / "outside-spokes"
        outside.mkdir()
        spoke = self.fleet / "spokes" / "example-tenant"
        shutil.rmtree(spoke)
        spoke.symlink_to(outside)
        result = run_gen(self.fleet)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("outside the checkout", result.stderr.lower())
        self.assertEqual(list(outside.iterdir()), [])

    def test_apply_pins_refuses_to_write_through_a_symlink(self):
        versions = self.fleet / "versions.yaml"
        outside = self.work / "outside-versions.yaml"
        outside.write_text(versions.read_text())
        before = outside.read_text()
        versions.unlink()
        versions.symlink_to(outside)
        new_pins = self.work / "new.pins.yaml"
        new_pins.write_text(
            PINS.read_text().replace(
                "0.0.0-dev.20261023120000", "0.0.0-dev.20261101090000"
            )
        )
        result = subprocess.run(
            [
                sys.executable,
                str(APPLY),
                str(self.fleet),
                "--pins",
                str(new_pins),
                "--release",
                RELEASE,
            ],
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("symlink", result.stderr.lower())
        self.assertEqual(outside.read_text(), before)


class AzureSpokeSchemaTest(unittest.TestCase):
    def test_generated_azure_spoke_values_validate(self):
        try:
            import jsonschema
        except ImportError:
            self.skipTest("jsonschema is not installed")
        outputs = inputs.load_outputs(str(INPUTS))
        answers = inputs.load_answers(str(ANSWERS), str(ANSWERS_SCHEMA))
        pins = inputs.load_pins(str(PINS), outputs["acr_login_server"])
        ctx = render.Ctx(outputs, answers, pins, RELEASE, "0")
        schema = json.loads(SCHEMA.read_text())
        validator = jsonschema.Draft202012Validator(schema)
        self.assertTrue(ctx.tenants)
        for tenant in ctx.tenants:
            values = render.spoke_values(ctx, tenant)
            errors = sorted(
                validator.iter_errors(values), key=lambda err: list(err.absolute_path)
            )
            self.assertEqual(
                errors,
                [],
                "\n".join(
                    f"{list(err.absolute_path)}: {err.message}" for err in errors
                ),
            )
            self.assertEqual(values["cloud"], {"provider": "azure"})
            self.assertIn("azure", values["tenant"])
            self.assertIn("azure", values["secrets"])


if __name__ == "__main__":
    unittest.main()
