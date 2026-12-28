"""pulse_config_check.py: module ids and console link-outs (#1237)."""

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import pulse_config_check as check  # noqa: E402


def write(tmp, name, body):
    path = Path(tmp) / name
    path.write_text(body)
    return str(path)


class PulseConfigCheck(unittest.TestCase):
    def test_index_modules_and_a_missing_books_url_fail(self):
        modules = {
            "modules": [
                {"name": "planka", "enabled": True},
                {"name": "twenty", "enabled": True},
                {"name": "akaunting", "enabled": True},
                {"name": "rag-api", "enabled": False},
                {"name": "site", "state": "uninstall"},
            ]
        }
        data = {
            "PULSE_MODULES": "0,1,2",
            "BOARDS_URL": "https://boards.example",
            "CRM_URL": "https://crm.example",
        }
        errors = check.check_spoke(modules, data)
        self.assertTrue(any("PULSE_MODULES" in e for e in errors))
        data["PULSE_MODULES"] = "akaunting,planka,twenty"
        errors = check.check_spoke(modules, data)
        self.assertEqual(errors, ["akaunting is enabled and BOOKS_URL is unset"])

    def test_a_matching_spoke_passes(self):
        modules = {"modules": [{"name": "planka"}, {"name": "site", "enabled": True}]}
        data = {
            "PULSE_MODULES": "planka,site",
            "BOARDS_URL": "https://b.example",
            "SITE_URL": "https://www.example",
        }
        self.assertEqual(check.check_spoke(modules, data), [])

    def test_linkout_for_disabled_module_fails(self):
        modules = {
            "modules": [
                {"name": "planka", "enabled": True},
                {"name": "akaunting", "enabled": False},
                {"name": "site", "state": "uninstall"},
            ]
        }
        data = {
            "PULSE_MODULES": "planka",
            "BOARDS_URL": "https://b.example",
            "BOOKS_URL": "https://books.example",
            "SITE_URL": "https://www.example",
            "SIGN_URL": "https://sign.example",
            "ESIGN_URL": "https://esign.example",
        }
        errors = check.check_spoke(modules, data)
        self.assertIn("BOOKS_URL is set but module akaunting is not enabled", errors)
        self.assertIn("SITE_URL is set but module site is not enabled", errors)
        self.assertIn("SIGN_URL is set but module documenso is not enabled", errors)
        self.assertIn("ESIGN_URL is set but module documenso is not enabled", errors)

    def test_external_site_url_allowed_when_site_module_absent(self):
        modules = {"modules": [{"name": "planka", "enabled": True}]}
        data = {
            "PULSE_MODULES": "planka",
            "BOARDS_URL": "https://b.example",
            "SITE_URL": "https://www.external.example",
        }
        self.assertEqual(check.check_spoke(modules, data), [])

    def test_documenso_accepts_sign_or_esign_url(self):
        modules = {"modules": [{"name": "documenso", "enabled": True}]}
        self.assertEqual(
            check.check_spoke(
                modules,
                {"PULSE_MODULES": "documenso", "SIGN_URL": "https://sign.example"},
            ),
            [],
        )
        self.assertEqual(
            check.check_spoke(
                modules,
                {"PULSE_MODULES": "documenso", "ESIGN_URL": "https://esign.example"},
            ),
            [],
        )

    def test_hub_docs_bucket_and_mode(self):
        self.assertEqual(
            check.check_hub({"pulse": {"profile": "hub"}}, {"PULSE_MODE": "hub"}), []
        )
        errors = check.check_hub(
            {"pulse": {"profile": "hub"}},
            {"PULSE_MODE": "spoke", "PULSE_DOCS_BUCKET": "az://acct/docs"},
        )
        self.assertEqual(len(errors), 2)
        self.assertEqual(check.check_hub({"pulse": {}}, {"PULSE_MODE": "spoke"}), [])

    def test_cli(self):
        with tempfile.TemporaryDirectory() as tmp:
            modules = write(
                tmp, "modules.yaml", "modules:\n- name: planka\n  enabled: true\n"
            )
            cm = write(
                tmp,
                "cm.json",
                json.dumps(
                    {"data": {"PULSE_MODULES": "0", "BOARDS_URL": "https://b.example"}}
                ),
            )
            self.assertEqual(check.main(["spoke", "--modules", modules, "--cm", cm]), 1)
            cm = write(
                tmp,
                "cm.json",
                json.dumps(
                    {
                        "data": {
                            "PULSE_MODULES": "planka",
                            "BOARDS_URL": "https://b.example",
                        }
                    }
                ),
            )
            self.assertEqual(check.main(["spoke", "--modules", modules, "--cm", cm]), 0)


if __name__ == "__main__":
    unittest.main()
