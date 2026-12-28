"""Tests for upstream module license metadata and Mattermost Enterprise Edition default (#1676)."""

import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]


def _load_yaml(path: Path) -> dict:
    return yaml.safe_load(path.read_text(encoding="utf-8"))


class ModuleLicensesTest(unittest.TestCase):
    def test_mattermost_defaults_to_enterprise_edition(self) -> None:
        manifest = _load_yaml(ROOT / "modules/mattermost/module.yaml")
        values = _load_yaml(ROOT / "modules/mattermost/chart/values.yaml")

        images = {img["name"]: img for img in manifest["spec"]["images"]}
        mm_ref = images["mattermost"]["ref"]
        self.assertTrue(
            mm_ref.startswith(
                "docker.io/mattermost/mattermost-enterprise-edition@sha256:"
            ),
            f"expected mattermost-enterprise-edition digest pin, got {mm_ref}",
        )
        self.assertEqual(values["image"], mm_ref)

        lic = manifest["metadata"]["license"]
        self.assertIn("commercial", lic.lower())
        self.assertIn("Entry tier", lic)
        self.assertIn("10,000-message", lic)
        self.assertIn("Team Edition", lic)
        self.assertIn("mattermost-team-edition", lic)
        self.assertIn("MIT", lic)
        self.assertIn("AGPL-3.0", lic)

    def test_twenty_license_documents_community_and_enterprise_boundary(self) -> None:
        manifest = _load_yaml(ROOT / "modules/twenty/module.yaml")
        lic = manifest["metadata"]["license"]
        self.assertIn("AGPL-3.0", lic)
        self.assertIn("Enterprise", lic)

    def test_documenso_license_documents_agpl(self) -> None:
        manifest = _load_yaml(ROOT / "modules/documenso/module.yaml")
        lic = manifest["metadata"]["license"]
        self.assertIn("AGPL-3.0", lic)
        self.assertIn("unmodified", lic)

    def test_open_webui_license_documents_branding_clause_and_exceptions(self) -> None:
        manifest = _load_yaml(ROOT / "modules/open-webui/module.yaml")
        lic = manifest["metadata"]["license"]
        self.assertIn("Open WebUI License", lic)
        self.assertIn("branding", lic.lower())
        self.assertIn("50", lic)

    def test_planka_license_documents_fair_use_and_hosted_service_restriction(
        self,
    ) -> None:
        manifest = _load_yaml(ROOT / "modules/planka/module.yaml")
        lic = manifest["metadata"]["license"]
        self.assertIn("PLANKA Community License v1.1", lic)
        self.assertIn("Fair Use", lic)
        self.assertIn("hosted service", lic.lower())
        self.assertIn("Pro/Enterprise", lic)
        self.assertIn("2.1.x", lic)
        self.assertIn("OIDC", lic)

    def test_upstream_module_images_not_rehosted_under_axle_ghcr(self) -> None:
        for mod in ("twenty", "documenso", "open-webui", "planka", "mattermost"):
            manifest = _load_yaml(ROOT / "modules" / mod / "module.yaml")
            for img in manifest["spec"]["images"]:
                if img["name"] == "module-tools":
                    continue
                self.assertFalse(
                    img["ref"].startswith("ghcr.io/brightwire-ai/axle"),
                    f"{mod} image {img['name']} must not be re-hosted under ghcr.io/brightwire-ai/axle",
                )


if __name__ == "__main__":
    unittest.main()
