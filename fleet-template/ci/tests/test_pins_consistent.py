"""pins-consistent: versions.yaml against the bootstrap Applications, the bootstrap values and the spokes."""

import contextlib
import io
import pathlib
import sys
import tempfile
import textwrap
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import pins_consistent as pc  # noqa: E402

REG = "acr.example.test/axle"
D1, D2, D3 = ("sha256:" + c * 64 for c in "abc")

FILES = {
    "versions.yaml": f"""
        release: v1.0.0
        axle:
          registry: {REG}/charts
          charts:
            axle-platform: "1.0.0"
            axle-argocd-bootstrap: "1.0.0"
            axle-hub: "1.0.1"
            axle-spoke: "1.0.2"
        modules:
          planka: "2.0.0"
        images:
          gateway: {REG}/gateway@{D1}
        packs:
          spoke-base:
            version: "0.1.0"
            image: {REG}/packs/spoke-base@{D2}
        upstream:
          keycloakx: 7.3.2
        """,
    "roster.yaml": "canary: canary-tenant\norder: [canary-tenant, example-tenant]\n",
    "bootstrap/axle-platform.yaml": f"""
        apiVersion: argoproj.io/v1alpha1
        kind: Application
        metadata: {{name: axle-platform}}
        spec:
          sources:
            - {{repoURL: {REG}/charts, chart: axle-platform, targetRevision: 1.0.0}}
            - {{repoURL: https://github.com/example-org/example-fleet.git, targetRevision: main, ref: fleet}}
        """,
    "bootstrap/keycloak.yaml": """
        apiVersion: argoproj.io/v1alpha1
        kind: Application
        metadata: {name: keycloak}
        spec:
          sources:
            - {repoURL: https://codecentric.github.io/helm-charts, chart: keycloakx, targetRevision: 7.3.2}
        """,
    "bootstrap/hub-boards.yaml": f"""
        apiVersion: argoproj.io/v1alpha1
        kind: Application
        metadata: {{name: hub-boards}}
        spec:
          sources:
            - {{repoURL: {REG}/charts, chart: module-planka, targetRevision: 2.0.0}}
        """,
    "bootstrap/values/axle-argocd-bootstrap.yaml": f"""
        charts:
          registry: {REG}/charts
          spoke: {{version: 1.0.2}}
          hub: {{version: 1.0.1}}
        moduleApplicationSet:
          versions: {{planka: 2.0.0}}
        """,
    "spokes/example-tenant/values.yaml": f"""
        slug: example-tenant
        chartVersion: "1.0.2"
        pack: {{name: spoke-base, version: 0.1.0, image: {REG}/packs/spoke-base@{D2}}}
        images: {{gateway: {REG}/gateway@{D1}}}
        """,
    "spokes/example-tenant/modules.yaml": "modules:\n  - {name: planka, enabled: true}\n",
    "spokes/canary-tenant/values.yaml": 'slug: canary-tenant\nchartVersion: "1.0.2"\n',
    "hub/values.yaml": f"controlApi: {{image: {REG}/gateway@{D1}}}\n",
}


class PinsConsistentTest(unittest.TestCase):
    def tree(self, **changes):
        d = tempfile.mkdtemp()
        for rel, text in {**FILES, **changes}.items():
            p = pathlib.Path(d, rel)
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(textwrap.dedent(text).lstrip())
        return d

    def run_check(self, root, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            rc = pc.main(["--root", root, *args])
        return rc, out.getvalue()

    def test_consistent_tree_passes(self):
        rc, out = self.run_check(self.tree())
        self.assertEqual(rc, 0, out)
        self.assertIn("pins-consistent ok", out)

    def test_bootstrap_target_revision_drift_fails(self):
        bad = FILES["bootstrap/axle-platform.yaml"].replace(
            "targetRevision: 1.0.0}", "targetRevision: 0.9.0}"
        )
        rc, out = self.run_check(self.tree(**{"bootstrap/axle-platform.yaml": bad}))
        self.assertEqual(rc, 1)
        self.assertIn("axle-platform: targetRevision 0.9.0, versions.yaml 1.0.0", out)

    def test_upstream_and_module_chart_drift_fail(self):
        kc = FILES["bootstrap/keycloak.yaml"].replace("7.3.2}", "7.0.0}")
        boards = FILES["bootstrap/hub-boards.yaml"].replace("2.0.0}", "1.9.0}")
        rc, out = self.run_check(
            self.tree(
                **{"bootstrap/keycloak.yaml": kc, "bootstrap/hub-boards.yaml": boards}
            )
        )
        self.assertEqual(rc, 1)
        self.assertIn("upstream.keycloakx", out)
        self.assertIn("module-planka: targetRevision 1.9.0", out)

    def test_bootstrap_values_drift_fails(self):
        bad = FILES["bootstrap/values/axle-argocd-bootstrap.yaml"].replace(
            "spoke: {version: 1.0.2}", "spoke: {version: 1.0.0}"
        )
        bad = bad.replace("{planka: 2.0.0}", "{planka: 2.0.0, twenty: 1.0.0}")
        rc, out = self.run_check(
            self.tree(**{"bootstrap/values/axle-argocd-bootstrap.yaml": bad})
        )
        self.assertEqual(rc, 1)
        self.assertIn("charts.spoke.version 1.0.0", out)
        self.assertIn("moduleApplicationSet.versions differs", out)

    def test_spoke_chart_image_and_pack_drift_fail(self):
        bad = (
            FILES["spokes/example-tenant/values.yaml"]
            .replace('"1.0.2"', '"1.0.0"')
            .replace(f"gateway@{D1}", f"gateway@{D3}")
        )
        bad = bad.replace("version: 0.1.0", "version: 0.0.9")
        rc, out = self.run_check(
            self.tree(**{"spokes/example-tenant/values.yaml": bad})
        )
        self.assertEqual(rc, 1)
        self.assertIn("chartVersion 1.0.0", out)
        self.assertIn("images.gateway", out)
        self.assertIn("pack.version 0.0.9", out)

    def test_unknown_artifact_under_the_registry_fails(self):
        rc, out = self.run_check(
            self.tree(
                **{
                    "hub/values.yaml": f"controlApi: {{image: {REG}/control-api@{D3}}}\n"
                }
            )
        )
        self.assertEqual(rc, 1)
        self.assertIn("is not an artifact of the release", out)

    def test_canary_may_run_ahead_unless_strict(self):
        ahead = 'slug: canary-tenant\nchartVersion: "1.1.0-rc.1"\n'
        root = self.tree(**{"spokes/canary-tenant/values.yaml": ahead})
        rc, out = self.run_check(root)
        self.assertEqual(rc, 0, out)
        self.assertIn("canary candidate", out)
        rc, out = self.run_check(root, "--strict")
        self.assertEqual(rc, 1)

    def test_module_entry_version_is_a_candidate(self):
        mods = "modules:\n  - {name: planka, enabled: true, version: 2.1.0}\n"
        rc, out = self.run_check(
            self.tree(**{"spokes/example-tenant/modules.yaml": mods})
        )
        self.assertEqual(rc, 1)
        self.assertIn("module planka pins its own version", out)

    def test_against_an_import_release_pins_file(self):
        root = self.tree()
        pins = pathlib.Path(root, "release.pins.yaml")
        text = textwrap.dedent(FILES["versions.yaml"]).replace("release: v1.0.0\n", "")
        text = text[: text.index("upstream:")]
        pins.write_text(text)
        self.assertEqual(self.run_check(root, "--pins", str(pins))[0], 0)
        pins.write_text(text.replace('planka: "2.0.0"', 'planka: "2.0.1"'))
        rc, out = self.run_check(root, "--pins", str(pins))
        self.assertEqual(rc, 1)
        self.assertIn("versions.yaml modules differs", out)

    def test_allow_newer_packs_permits_higher_fleet_pack_version(self):
        root = self.tree()
        pins = pathlib.Path(root, "release.pins.yaml")
        text = textwrap.dedent(FILES["versions.yaml"]).replace("release: v1.0.0\n", "")
        text = text[: text.index("upstream:")]
        older = text.replace('version: "0.1.0"', 'version: "0.0.9"').replace(
            f"spoke-base@{D2}", f"spoke-base@{D3}"
        )
        pins.write_text(older)
        rc, out = self.run_check(root, "--strict", "--pins", str(pins))
        self.assertEqual(rc, 1)
        self.assertIn("versions.yaml packs differs", out)
        rc, out = self.run_check(
            root, "--strict", "--pins", str(pins), "--allow-newer-packs"
        )
        self.assertEqual(rc, 0, out)
        self.assertIn("kept above", out)

    def test_az01_runner_flags_not_required_when_runners_disabled(self):
        hub = f"controlApi: {{image: {REG}/gateway@{D1}}}\nrunners:\n  enabled: false\n"
        rc, out = self.run_check(self.tree(**{"hub/values.yaml": hub}))
        self.assertEqual(rc, 0, out)
        self.assertIn("pins-consistent ok", out)

    def test_az01_runner_flags_all_explicit_passes_when_runners_enabled(self):
        flags = "\n".join(
            f"  {flag}: {'true' if i % 2 == 0 else 'false'}"
            for i, flag in enumerate(pc.RUNNER_EXPLICIT_FLAGS)
        )
        hub = (
            f"controlApi: {{image: {REG}/gateway@{D1}}}\n"
            "runners:\n"
            "  enabled: true\n"
            f"{flags}\n"
        )
        rc, out = self.run_check(self.tree(**{"hub/values.yaml": hub}))
        self.assertEqual(rc, 0, out)
        self.assertIn("pins-consistent ok", out)

    def test_az01_runner_flags_unset_or_non_bool_fails_when_runners_enabled(self):
        hub_missing_all = (
            f"controlApi: {{image: {REG}/gateway@{D1}}}\nrunners:\n  enabled: true\n"
        )
        rc, out = self.run_check(self.tree(**{"hub/values.yaml": hub_missing_all}))
        self.assertEqual(rc, 1)
        for flag in pc.RUNNER_EXPLICIT_FLAGS:
            self.assertIn(f"runners.{flag} must be set explicitly", out)

        # Missing one flag and non-boolean (string/null) on two others also fail.
        hub_partial = (
            f"controlApi: {{image: {REG}/gateway@{D1}}}\n"
            "runners:\n"
            "  enabled: true\n"
            "  forceDraft: true\n"
            "  policyFailClosed: true\n"
            "  childScope: false\n"
            "  briefIsData: true\n"
            "  egressAllowlist: 'false'\n"
            "  spendCeiling: null\n"
            "  packageMirrorOnly: false\n"
        )
        rc, out = self.run_check(self.tree(**{"hub/values.yaml": hub_partial}))
        self.assertEqual(rc, 1)
        self.assertIn("runners.egressAllowlist must be set explicitly", out)
        self.assertIn("runners.spendCeiling must be set explicitly", out)
        self.assertIn("runners.auditRecord must be set explicitly", out)
        self.assertNotIn("runners.forceDraft must be set explicitly", out)


if __name__ == "__main__":
    unittest.main()
