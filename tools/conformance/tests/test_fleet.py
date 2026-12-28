"""yamlite (the stdlib YAML subset reader) and the Fleet model."""

import glob
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.dirname(HERE))

import fakes  # noqa: E402
from conformance import yamlite  # noqa: E402
from conformance.fleet import Fleet, FleetError  # noqa: E402
from conformance.probes import REPO  # noqa: E402

try:
    import yaml  # noqa: F401
except ImportError:  # the suite itself never needs it
    yaml = None


class YamliteTest(unittest.TestCase):
    def test_subset(self):
        doc = """
# comment
a: 1
b: "two # not a comment"
c: 'it''s'
d: [x, "y, z", 3]
e: {k: v, n: null}
f:
  - name: one
    on: true
  - - nested
    - seq
  - plain # trailing
g: |
  line 1
    indented
h: >-
  folded
  text
i: ~
j: 0x1f
k: "multi
  line"
l: [a,
    b]
"quoted key": 1.5
"""
        self.assertEqual(
            yamlite.loads(doc),
            {
                "a": 1,
                "b": "two # not a comment",
                "c": "it's",
                "d": ["x", "y, z", 3],
                "e": {"k": "v", "n": None},
                "f": [{"name": "one", "on": True}, ["nested", "seq"], "plain"],
                "g": "line 1\n  indented\n",
                "h": "folded text",
                "i": None,
                "j": 31,
                "k": "multi line",
                "l": ["a", "b"],
                "quoted key": 1.5,
            },
        )

    def test_key_needs_space_or_end_of_line_after_the_colon(self):
        doc = "nested:\nkey:\n  inner: 1\nurl: http://x.example:8080/p\nlist:\n  - a:b\n  - c: d\nempty:\n"
        self.assertEqual(
            yamlite.loads(doc),
            {
                "nested": None,
                "key": {"inner": 1},
                "url": "http://x.example:8080/p",
                "list": ["a:b", {"c": "d"}],
                "empty": None,
            },
        )
        self.assertEqual(yamlite.loads("a:b\n"), "a:b")

    def test_unsupported_constructs_raise(self):
        for bad in (
            "a: &x 1\nb: *x\n",
            "a: !!str 1\n",
            "a: b\n  c\n",
            "a:\n  - x\n y: 1\n",
        ):
            with self.subTest(bad=bad):
                with self.assertRaises(yamlite.YamlError):
                    yamlite.loads(bad)

    @unittest.skipIf(yaml is None, "PyYAML not installed: parity not checked")
    def test_parity_with_pyyaml_on_every_values_file(self):
        files = subprocess.run(
            [
                "git",
                "-C",
                REPO,
                "ls-files",
                "*values*.yaml",
                "docs/templates/fleet/*.yaml",
                "charts/*/tests/*.yaml",
                "modules/*/chart/tests/*.yaml",
            ],
            capture_output=True,
            text=True,
        ).stdout.split()
        self.assertGreater(len(files), 20)
        for f in files:
            with self.subTest(file=f):
                with open(os.path.join(REPO, f)) as fh:
                    want = yaml.safe_load(fh)
                self.assertEqual(yamlite.load_file(os.path.join(REPO, f)), want)


class FleetTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="conformance-fleet-")
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def test_derived_values(self):
        fakes.write_fleet(self.tmp, "azure")
        f = Fleet(self.tmp)
        self.assertEqual(
            (f.provider, f.edge_flavor, f.chat_provider, f.domain),
            ("azure", "agc", "mattermost", "example.test"),
        )
        self.assertEqual(f.tenants(), [fakes.A, fakes.B])
        self.assertEqual(f.canary, fakes.A)
        self.assertEqual(f.namespace(fakes.A), f"spoke-{fakes.A}")
        self.assertEqual(f.allowed_registries, [fakes.ACR])
        self.assertEqual(f.spoke_backups_url(fakes.A), f"az://staxle/{fakes.A}-backups")
        self.assertEqual(f.hub_backups_url, "az://staxle/backups")
        self.assertEqual(f.hub_namespace, "hub")
        self.assertEqual(
            f.realms(),
            {
                "hub": ["microsoft"],
                f"client-{fakes.A}": ["microsoft"],
                f"client-{fakes.B}": [],
            },
        )
        hosts = dict(f.hostnames())
        self.assertEqual(
            sorted(hosts),
            sorted(
                [
                    f"{fakes.A}.example.test",
                    f"{fakes.B}.example.test",
                    f"{fakes.A}-boards.example.test",
                    f"{fakes.B}-boards.example.test",
                    "auth.example.test",
                    "hub-threads.example.test",
                    "mcp.example.test",
                ]
            ),
        )
        self.assertEqual(hosts["mcp.example.test"], "hub/values.yaml.mcpAxle.hostname")
        pins = f.pinned_images()
        self.assertEqual(set(pins[f"{fakes.ACR}/axle/gateway"]), {fakes.D1})
        self.assertIn(
            f"spokes/{fakes.A}/values.yaml.images.gateway",
            pins[f"{fakes.ACR}/axle/gateway"][fakes.D1],
        )

    def test_gcp_defaults(self):
        fakes.write_fleet(self.tmp, "gcp")
        os.remove(os.path.join(self.tmp, "bootstrap/values/axle-platform.yaml"))
        f = Fleet(self.tmp)
        self.assertEqual(
            (f.provider, f.edge_flavor, f.ns_prefix, f.tenant_label),
            ("", "gke", "spoke-", "axle.dev/tenant"),
        )
        self.assertEqual(
            f.spoke_backups_url(fakes.A), f"gs://axle-test-{fakes.A}-backups"
        )

    def test_not_a_fleet(self):
        with self.assertRaises(FleetError):
            Fleet(self.tmp)

    def test_release_pins_file(self):
        fakes.write_fleet(self.tmp, "azure")
        with open(os.path.join(self.tmp, "release-pins.yaml"), "w") as fh:
            fh.write(f"images:\n  runner: {fakes.ACR}/axle/runner@{fakes.D2}\n")
        self.assertEqual(
            Fleet(self.tmp).pinned_images()[f"{fakes.ACR}/axle/runner"],
            {fakes.D2: ["release-pins.yaml.images.runner"]},
        )

    def test_template_fleet_parses(self):
        root = os.path.join(REPO, "docs/templates/fleet")
        for f in glob.glob(os.path.join(root, "**/*.yaml"), recursive=True):
            with self.subTest(file=f):
                yamlite.load_file(f)


if __name__ == "__main__":
    unittest.main()
