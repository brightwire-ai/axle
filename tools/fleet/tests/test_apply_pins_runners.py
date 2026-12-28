"""Regression tests for apply-pins.py not duplicating top-level runners in hub/values.yaml."""

from __future__ import annotations

import pathlib
import re
import subprocess
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path.insert(0, str(HERE.parent))

from fleetlib import blocks, yamlio  # noqa: E402

APPLY_PINS = HERE.parent / "apply-pins.py"
PINS = ROOT / "tests" / "fixtures" / "fleet-pins.example.yaml"
ACR = "acrax1example.azurecr.io"
OLD_DIGEST = "4" * 64
NEW_DIGEST = "a" * 63 + "f"
OLD_RELEASE = "v0.0.0-example"
NEW_RELEASE = "v0.0.1-example"

OPERATOR_RUNNERS_BLOCK = (
    "runners:\n  tenantContentRepos:\n    acme: example-org/example-content\n"
)


def _top_level_key_counts(text: str) -> dict[str, int]:
    """Count unindented YAML mapping keys across the full document (stdlib check)."""
    counts: dict[str, int] = {}
    for line in text.splitlines():
        if not line or line.startswith("#") or line[0].isspace():
            continue
        match = re.match(r"^['\"]?([A-Za-z0-9_.-]+)['\"]?:(?:\s|$)", line)
        if match:
            key = match.group(1)
            counts[key] = counts.get(key, 0) + 1
    return counts


def _write_fleet(root: pathlib.Path, hub_values_text: str) -> pathlib.Path:
    fleet = root / "fleet"
    (fleet / "hub").mkdir(parents=True)
    (fleet / ".axle-fleet.yaml").write_text(
        "# >>> axle-generated: generated\n"
        "generated:\n"
        f"  release: {OLD_RELEASE}\n"
        "  blocks:\n"
        "    - hub/values.yaml#install\n"
        "  install:\n"
        f"    acrLoginServer: {ACR}\n"
        "  inputs:\n"
        f"    pins: {'0' * 64}\n"
        "# <<< axle-generated: generated\n",
        encoding="utf-8",
    )
    (fleet / "hub" / "values.yaml").write_text(hub_values_text, encoding="utf-8")
    return fleet


def _write_new_pins(root: pathlib.Path) -> pathlib.Path:
    pins_path = root / "new-pins.yaml"
    pins_path.write_text(
        PINS.read_text(encoding="utf-8")
        .replace(OLD_DIGEST, NEW_DIGEST)
        .replace("0.0.0-dev.20261023120000", "0.0.0-dev.20261101090000"),
        encoding="utf-8",
    )
    return pins_path


def _run_apply_pins(
    fleet: pathlib.Path,
    pins_path: pathlib.Path,
    extra_args: list[str] | None = None,
) -> subprocess.CompletedProcess[str]:
    cmd = [
        sys.executable,
        str(APPLY_PINS),
        str(fleet),
        "--pins",
        str(pins_path),
        "--release",
        NEW_RELEASE,
    ]
    if extra_args:
        cmd.extend(extra_args)
    return subprocess.run(cmd, capture_output=True, text=True, check=False)


class ApplyPinsDuplicateRunnersTest(unittest.TestCase):
    def test_outside_runners_not_duplicated_when_filling_mcp_reads(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            hub_text = (
                "# >>> axle-generated: install\n"
                "controlApi:\n"
                f"  image: {ACR}/axle/control-api@sha256:{OLD_DIGEST}\n"
                "  fleet:\n"
                "    repo: example-org/example-fleet\n"
                "  tenants:\n"
                "    - slug: hub\n"
                "    - slug: acme\n"
                "# <<< axle-generated: install\n" + OPERATOR_RUNNERS_BLOCK
            )
            fleet = _write_fleet(root, hub_text)
            pins_path = _write_new_pins(root)

            res = _run_apply_pins(fleet, pins_path)
            self.assertEqual(res.returncode, 0, res.stderr)

            after = (fleet / "hub" / "values.yaml").read_text(encoding="utf-8")
            counts = _top_level_key_counts(after)
            self.assertEqual(counts.get("runners"), 1, after)

            install_body = blocks.body_of(after, "install") or ""
            install_data = yamlio.loads(install_body)
            self.assertNotIn("runners", install_data)
            self.assertEqual(
                install_data["controlApi"]["image"],
                f"{ACR}/axle/control-api@sha256:{NEW_DIGEST}",
            )
            self.assertEqual(
                install_data["controlApi"]["repos"]["allowlist"],
                ["example-fleet", "example-org/acme-content"],
            )
            self.assertEqual(
                install_data["controlApi"]["hubMemory"],
                {"enabled": True},
            )
            self.assertIn(OPERATOR_RUNNERS_BLOCK, after)

    def test_outside_runners_not_duplicated_when_mcp_reads_already_present(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            hub_text = (
                "# >>> axle-generated: install\n"
                "# keep this operator note inside the managed block\n"
                "controlApi:\n"
                f"  image: {ACR}/axle/control-api@sha256:{OLD_DIGEST}\n"
                "  fleet:\n"
                "    repo: example-org/example-fleet\n"
                "  tenants:\n"
                "    - slug: hub\n"
                "    - slug: acme\n"
                "  repos:\n"
                "    allowlist:\n"
                "      - example-fleet\n"
                "      - example-org/acme-content\n"
                "  sweep:\n"
                "    tenants:\n"
                "      hub:\n"
                "        enabled: true\n"
                "        mode: report\n"
                "      acme:\n"
                "        enabled: true\n"
                "        mode: report\n"
                "  hubMemory:\n"
                "    enabled: true\n"
                "# <<< axle-generated: install\n" + OPERATOR_RUNNERS_BLOCK
            )
            fleet = _write_fleet(root, hub_text)
            pins_path = _write_new_pins(root)

            res = _run_apply_pins(fleet, pins_path)
            self.assertEqual(res.returncode, 0, res.stderr)

            after = (fleet / "hub" / "values.yaml").read_text(encoding="utf-8")
            counts = _top_level_key_counts(after)
            self.assertEqual(counts.get("runners"), 1, after)
            self.assertIn("# keep this operator note inside the managed block", after)
            self.assertIn(f"{ACR}/axle/control-api@sha256:{NEW_DIGEST}", after)
            self.assertIn(OPERATOR_RUNNERS_BLOCK, after)

    def test_outside_runners_not_duplicated_on_charts_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            hub_text = (
                "# >>> axle-generated: install\n"
                "# keep this comment\n"
                "controlApi:\n"
                f"  image: {ACR}/axle/control-api@sha256:{OLD_DIGEST}\n"
                "  fleet:\n"
                "    repo: example-org/example-fleet\n"
                "  tenants:\n"
                "    - slug: hub\n"
                "    - slug: acme\n"
                "  repos:\n"
                "    allowlist:\n"
                "      - example-fleet\n"
                "      - example-org/acme-content\n"
                "  sweep:\n"
                "    tenants:\n"
                "      hub:\n"
                "        enabled: true\n"
                "        mode: report\n"
                "      acme:\n"
                "        enabled: true\n"
                "        mode: report\n"
                "  hubMemory:\n"
                "    enabled: true\n"
                "# <<< axle-generated: install\n" + OPERATOR_RUNNERS_BLOCK
            )
            fleet = _write_fleet(root, hub_text)
            pins_path = _write_new_pins(root)

            res = _run_apply_pins(fleet, pins_path, extra_args=["--charts-only"])
            self.assertEqual(res.returncode, 0, res.stderr)

            after = (fleet / "hub" / "values.yaml").read_text(encoding="utf-8")
            self.assertEqual(after, hub_text)

    def test_outside_runners_leaves_existing_managed_runners_unmodified(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            hub_text = (
                "# >>> axle-generated: install\n"
                "controlApi:\n"
                f"  image: {ACR}/axle/control-api@sha256:{OLD_DIGEST}\n"
                "  fleet:\n"
                "    repo: example-org/example-fleet\n"
                "  tenants:\n"
                "    - slug: hub\n"
                "    - slug: acme\n"
                "runners:\n"
                "  enabled: false\n"
                "# <<< axle-generated: install\n" + OPERATOR_RUNNERS_BLOCK
            )
            fleet = _write_fleet(root, hub_text)
            pins_path = _write_new_pins(root)

            res = _run_apply_pins(fleet, pins_path)
            self.assertEqual(res.returncode, 0, res.stderr)

            after = (fleet / "hub" / "values.yaml").read_text(encoding="utf-8")
            install_body = blocks.body_of(after, "install") or ""
            install_data = yamlio.loads(install_body)
            self.assertEqual(install_data["runners"], {"enabled": False})
            self.assertNotIn("tenantContentRepos", install_data["runners"])
            self.assertIn(OPERATOR_RUNNERS_BLOCK, after)

    def test_without_outside_runners_still_adds_managed_runners(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            hub_text = (
                "# >>> axle-generated: install\n"
                "controlApi:\n"
                f"  image: {ACR}/axle/control-api@sha256:{OLD_DIGEST}\n"
                "  fleet:\n"
                "    repo: example-org/example-fleet\n"
                "  tenants:\n"
                "    - slug: hub\n"
                "    - slug: acme\n"
                "# <<< axle-generated: install\n"
            )
            fleet = _write_fleet(root, hub_text)
            pins_path = _write_new_pins(root)

            res = _run_apply_pins(fleet, pins_path)
            self.assertEqual(res.returncode, 0, res.stderr)

            after = (fleet / "hub" / "values.yaml").read_text(encoding="utf-8")
            counts = _top_level_key_counts(after)
            self.assertEqual(counts.get("runners"), 1, after)

            install_body = blocks.body_of(after, "install") or ""
            install_data = yamlio.loads(install_body)
            self.assertEqual(
                install_data["runners"],
                {"tenantContentRepos": {"acme": "example-org/acme-content"}},
            )

    def test_outside_runners_detected_even_when_outside_yaml_has_anchors(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            outside_with_anchor = (
                "extraDefaults: &defaults\n  enabled: true\n" + OPERATOR_RUNNERS_BLOCK
            )
            hub_text = (
                "# >>> axle-generated: install\n"
                "controlApi:\n"
                f"  image: {ACR}/axle/control-api@sha256:{OLD_DIGEST}\n"
                "  fleet:\n"
                "    repo: example-org/example-fleet\n"
                "  tenants:\n"
                "    - slug: hub\n"
                "    - slug: acme\n"
                "# <<< axle-generated: install\n" + outside_with_anchor
            )
            fleet = _write_fleet(root, hub_text)
            pins_path = _write_new_pins(root)

            res = _run_apply_pins(fleet, pins_path)
            self.assertEqual(res.returncode, 0, res.stderr)

            after = (fleet / "hub" / "values.yaml").read_text(encoding="utf-8")
            counts = _top_level_key_counts(after)
            self.assertEqual(counts.get("runners"), 1, after)
            install_data = yamlio.loads(blocks.body_of(after, "install") or "")
            self.assertNotIn("runners", install_data)
            self.assertIn(outside_with_anchor, after)

    def test_commented_or_indented_runners_outside_does_not_suppress_managed_runners(
        self,
    ):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            hub_text = (
                "# >>> axle-generated: install\n"
                "controlApi:\n"
                f"  image: {ACR}/axle/control-api@sha256:{OLD_DIGEST}\n"
                "  fleet:\n"
                "    repo: example-org/example-fleet\n"
                "  tenants:\n"
                "    - slug: hub\n"
                "    - slug: acme\n"
                "# <<< axle-generated: install\n"
                "# runners:\n"
                "#   tenantContentRepos: {}\n"
                "operatorNotes:\n"
                "  runners: note-only\n"
            )
            fleet = _write_fleet(root, hub_text)
            pins_path = _write_new_pins(root)

            res = _run_apply_pins(fleet, pins_path)
            self.assertEqual(res.returncode, 0, res.stderr)

            after = (fleet / "hub" / "values.yaml").read_text(encoding="utf-8")
            install_data = yamlio.loads(blocks.body_of(after, "install") or "")
            self.assertEqual(
                install_data["runners"],
                {"tenantContentRepos": {"acme": "example-org/acme-content"}},
            )


if __name__ == "__main__":
    unittest.main()
