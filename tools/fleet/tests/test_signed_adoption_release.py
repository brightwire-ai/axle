"""Fleet rendering and adoption of signedAdoptionRelease for spokes and hub-agents."""

from __future__ import annotations

import pathlib
import subprocess
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(HERE.parent))

from fleetlib import blocks, inputs, render, yamlio  # noqa: E402

FIX = ROOT / "tests" / "fixtures"
INPUTS, ANSWERS, PINS = (
    FIX / "fleet-inputs.example.json",
    FIX / "fleet-install.example.yaml",
    FIX / "fleet-pins.example.yaml",
)
GEN = HERE.parent / "new-fleet.py"
APPLY_PINS = HERE.parent / "apply-pins.py"
RELEASE = "v0.0.0-example"


SCHEMA = ROOT / "schemas" / "fleet-install-answers.v1.json"


def _make_ctx(release: str) -> render.Ctx:
    out = inputs.load_outputs(str(INPUTS))
    ans = inputs.load_answers(str(ANSWERS), str(SCHEMA))
    pins = inputs.load_pins(str(PINS), out["acr_login_server"])
    return render.Ctx(out, ans, pins, release, "0.0.0-test")


class SignedAdoptionReleaseFleetTest(unittest.TestCase):
    def test_spoke_and_hub_agents_emit_valid_release(self):
        ctx = _make_ctx("v1.4.0")
        tenant = ctx.a["tenants"][0]
        spoke = render.spoke_values(ctx, tenant)
        hub_agents = render.hub_agents_values(ctx)
        self.assertEqual(spoke["signedAdoptionRelease"], "v1.4.0")
        self.assertEqual(hub_agents["signedAdoptionRelease"], "v1.4.0")

    def test_spoke_and_hub_agents_omit_malformed_release(self):
        for bad in ("", "bad value", "-leading-dash", "v" * 129):
            ctx = _make_ctx(bad)
            tenant = ctx.a["tenants"][0]
            spoke = render.spoke_values(ctx, tenant)
            hub_agents = render.hub_agents_values(ctx)
            self.assertNotIn("signedAdoptionRelease", spoke)
            self.assertNotIn("signedAdoptionRelease", hub_agents)

    def test_apply_pins_updates_signed_adoption_release(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest = pathlib.Path(tmp) / "fleet"
            res = subprocess.run(
                [
                    sys.executable,
                    str(GEN),
                    str(dest),
                    "--inputs",
                    str(INPUTS),
                    "--answers",
                    str(ANSWERS),
                    "--release",
                    RELEASE,
                    "--pins",
                    str(PINS),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)

            spoke_files = sorted(dest.glob("spokes/*/values.yaml"))
            self.assertTrue(spoke_files, "expected generated spoke values")
            spoke_path = spoke_files[0]
            hub_agents_path = dest / "hub" / "agents-values.yaml"

            spoke_data = yamlio.loads(blocks.body_of(spoke_path.read_text(), "install"))
            hub_data = yamlio.loads(
                blocks.body_of(hub_agents_path.read_text(), "install")
            )
            self.assertEqual(spoke_data["signedAdoptionRelease"], RELEASE)
            self.assertEqual(hub_data["signedAdoptionRelease"], RELEASE)

            # Charts-only adoption must leave signedAdoptionRelease unchanged.
            charts_only = subprocess.run(
                [
                    sys.executable,
                    str(APPLY_PINS),
                    str(dest),
                    "--pins",
                    str(PINS),
                    "--release",
                    "v2.0.0",
                    "--charts-only",
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(charts_only.returncode, 0, charts_only.stderr)
            spoke_after_co = yamlio.loads(
                blocks.body_of(spoke_path.read_text(), "install")
            )
            self.assertEqual(spoke_after_co["signedAdoptionRelease"], RELEASE)

            # Full adoption updates signedAdoptionRelease (both parsed-YAML and commented blocks).
            text_with_comment = spoke_path.read_text().replace(
                f"signedAdoptionRelease: {RELEASE}",
                f"signedAdoptionRelease: {RELEASE}  # adopted release",
                1,
            )
            spoke_path.write_text(text_with_comment)

            adopted = subprocess.run(
                [
                    sys.executable,
                    str(APPLY_PINS),
                    str(dest),
                    "--pins",
                    str(PINS),
                    "--release",
                    "v2.1.0",
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(adopted.returncode, 0, adopted.stderr)

            spoke_after = yamlio.loads(
                blocks.body_of(spoke_path.read_text(), "install")
            )
            hub_after = yamlio.loads(
                blocks.body_of(hub_agents_path.read_text(), "install")
            )
            self.assertEqual(spoke_after["signedAdoptionRelease"], "v2.1.0")
            self.assertEqual(hub_after["signedAdoptionRelease"], "v2.1.0")
            self.assertIn("# adopted release", spoke_path.read_text())


if __name__ == "__main__":
    unittest.main()
