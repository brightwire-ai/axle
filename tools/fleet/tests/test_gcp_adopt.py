"""Tests for GCP Artifact Registry + WIF release adoption parity (PR 5)."""

from __future__ import annotations

import json
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
TESTS_DIR = Path(__file__).resolve().parent
FLEET_TOOLS_DIR = ROOT / "tools" / "fleet"
for p in (str(TESTS_DIR), str(FLEET_TOOLS_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)

from fleetlib import inputs  # noqa: E402
from test_install_steps import FIX, Seat  # noqa: E402

WORKFLOW = ROOT / "fleet-template" / ".github" / "workflows" / "adopt-release.yml"
GCP_IMAGES = "region-docker.example.test/example-proj/axle-images"
GCP_CHARTS = "region-docker.example.test/example-proj/axle-charts"


class GcpAdoptParityTests(unittest.TestCase):
    def setUp(self) -> None:
        self.s = Seat(self)

    def _convert_fleet_to_gcp_split_ar(self) -> str:
        """Rewrite the generated fixture fleet from Azure ACR to GCP split Artifact Registry."""
        old_acr = "acrax1example.azurecr.io"
        for path in self.s.fleet.rglob("*.yaml"):
            text = path.read_text(encoding="utf-8")
            updated = text.replace(f"{old_acr}/axle/charts", GCP_CHARTS).replace(
                f"{old_acr}/axle/", f"{GCP_IMAGES}/"
            )
            if path.name == ".axle-fleet.yaml":
                updated = updated.replace(
                    f"    acrLoginServer: {old_acr}\n",
                    f"    cloud: gcp\n"
                    f"    imagesRegistry: {GCP_IMAGES}\n"
                    f"    chartsRegistry: {GCP_CHARTS}\n",
                )
            if updated != text:
                path.write_text(updated, encoding="utf-8")
        return old_acr

    def _init_fleet_git(self) -> Path:
        origin = self.s.tmp / "origin.git"
        subprocess.run(["git", "init", "-q", "--bare", str(origin)], check=True)
        g = ["git", "-C", str(self.s.fleet)]
        subprocess.run(g + ["init", "-q", "-b", "main"], check=True)
        subprocess.run(g + ["add", "-A"], check=True)
        subprocess.run(
            g
            + [
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@example.test",
                "commit",
                "-qm",
                "init",
            ],
            check=True,
        )
        subprocess.run(g + ["remote", "add", "origin", str(origin)], check=True)
        subprocess.run(g + ["push", "-q", "origin", "main"], check=True)
        return origin

    def test_workflow_supports_gcp_wif_and_gates_azure_steps(self) -> None:
        text = WORKFLOW.read_text(encoding="utf-8")
        self.assertIn("google-github-actions/auth@", text)
        self.assertIn("token_format: access_token", text)
        self.assertIn("AXLE_CLOUD", text)
        self.assertIn("AXLE_WIF_PROVIDER", text)
        self.assertIn("AXLE_RELEASE_IMPORTER_SA", text)
        self.assertIn("AXLE_IMAGES_REGISTRY", text)
        self.assertIn("AXLE_CHARTS_REGISTRY", text)
        self.assertIn("ADOPT_PINS_ONLY", text)
        self.assertIn("steps.ids.outputs.cloud == 'azure'", text)
        self.assertIn("steps.ids.outputs.cloud == 'gcp'", text)
        self.assertIn("oauth2accesstoken", text)

    def test_load_pins_accepts_gcp_split_registries_and_refuses_mismatch(self) -> None:
        gcp_pins = (
            (FIX / "fleet-pins.example.yaml")
            .read_text(encoding="utf-8")
            .replace("acrax1example.azurecr.io/axle/charts", GCP_CHARTS)
            .replace("acrax1example.azurecr.io/axle/", f"{GCP_IMAGES}/")
        )
        pins_file = self.s.tmp / "gcp-pins.yaml"
        pins_file.write_text(gcp_pins, encoding="utf-8")

        loaded = inputs.load_pins(
            str(pins_file),
            images_registry=GCP_IMAGES,
            charts_registry=GCP_CHARTS,
        )
        self.assertEqual(loaded["axle"]["registry"], GCP_CHARTS)

        with self.assertRaises(inputs.InputError) as ctx:
            inputs.load_pins(
                str(pins_file),
                images_registry=GCP_IMAGES,
                charts_registry="region-docker.example.test/other-proj/axle-charts",
            )
        self.assertIn("axle.registry", str(ctx.exception))

    def test_adopt_gcp_split_ar_end_to_end_skips_az_and_passes_pins_consistent(
        self,
    ) -> None:
        old_acr = self._convert_fleet_to_gcp_split_ar()
        self._init_fleet_git()

        good_digest = "sha256:" + "d" * 64
        moved = (
            (FIX / "fleet-pins.example.yaml")
            .read_text(encoding="utf-8")
            .replace(f"{old_acr}/axle/charts", GCP_CHARTS)
            .replace(f"{old_acr}/axle/", f"{GCP_IMAGES}/")
            .replace("0.0.0-dev.20261023120000", "0.0.0-dev.20261211090000")
        )
        (self.s.tmp / "gcp-moved.yaml").write_text(moved, encoding="utf-8")

        recorded_args = self.s.tmp / "import-args.txt"
        fake = self.s.tmp / "import-release.sh"
        fake.write_text(
            "#!/usr/bin/env bash\n"
            f'printf "%s\\n" "$@" > {recorded_args}\n'
            f'cp {self.s.tmp / "gcp-moved.yaml"} "$4"\n'
            f'printf "%s\\n" "{good_digest}" > "$RUN/release.manifest.digest"\n',
            encoding="utf-8",
        )

        r = self.s.step(
            "adopt.sh",
            "v1.2.3-gcp",
            IMPORT_RELEASE=str(fake),
            ADOPT_EXPECTED_DIGEST=good_digest,
            ADOPT_PINS_ONLY="1",
        )
        self.assertEqual(r.returncode, 0, r.stderr)

        # Must NEVER call az acr login on a GCP fleet
        calls = self.s.calls()
        self.assertNotIn("az acr login", calls)

        # Verify import-release.sh received GCP split AR flags and --pins-only
        import_argv = recorded_args.read_text(encoding="utf-8").splitlines()
        self.assertEqual(import_argv[0], "v1.2.3-gcp")
        self.assertEqual(import_argv[1], GCP_IMAGES)
        self.assertIn("--no-axle-suffix", import_argv)
        self.assertIn("--charts-registry", import_argv)
        self.assertEqual(
            import_argv[import_argv.index("--charts-registry") + 1], GCP_CHARTS
        )
        self.assertIn("--pins-only", import_argv)

        # Verify PR opened on release/v1.2.3-gcp and versions.yaml carries GCP charts registry
        self.assertIn("gh pr create --base main --head release/v1.2.3-gcp", calls)
        versions_text = (self.s.fleet / "versions.yaml").read_text(encoding="utf-8")
        self.assertIn(f"registry: {GCP_CHARTS}", versions_text)
        self.assertIn(f"{GCP_IMAGES}/", versions_text)

        result = json.loads(
            (self.s.run_dir / "adopt-result.json").read_text(encoding="utf-8")
        )
        self.assertEqual(result["version"], "v1.2.3-gcp")
        self.assertEqual(result["digest"], good_digest)


if __name__ == "__main__":
    unittest.main()
