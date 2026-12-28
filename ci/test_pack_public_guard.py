#!/usr/bin/env python3
"""The packs guard rejects tenant paths and identifiers, and allows the generic layout."""

from __future__ import annotations

import contextlib
import io
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import lint_report
import pack_public_guard as guard

ROOT = Path(__file__).resolve().parents[1]
PUBLIC_KEY = (
    "-----BEGIN PUBLIC KEY-----\n"
    "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE\n"
    "-----END PUBLIC KEY-----\n"
)
PATTERN = r"client-(acme-co|pilot)|pilot-project|[a-z0-9-]+\.acme\.test"


def write_tree(root: Path, files: dict[str, str]) -> None:
    for rel, text in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")


class PackPublicGuardTest(unittest.TestCase):
    def test_pattern_is_read_from_ci_and_not_copied(self):
        ci = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        pattern = lint_report.layering_pattern(ci)
        source = Path(guard.__file__).read_text(encoding="utf-8")
        self.assertNotIn(pattern, source)
        self.assertNotIn(pattern, Path(__file__).read_text(encoding="utf-8"))

    def test_missing_packs_directory_is_clean(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(guard.scan(Path(tmp), PATTERN), [])

    def test_generic_layout_is_clean(self):
        files = {
            "packs/README.md": "Generic packs. Tenant packs stay private.\n",
            "packs/spoke-base/skills/client-skill-authoring/SKILL.md": "generic\n",
            "packs/hub/pack.yaml": "name: hub\n",
            "packs/hub-customer/pack.yaml": "name: hub-customer\n",
            "packs/departments/legal/pack.yaml": "name: legal\n",
            "packs/departments/_template/pack.yaml": "name: template\n",
            "packs/schemas/pack.schema.json": "{}\n",
            "packs/tools/validate-pack.py": "print('ok')\n",
            "packs/tools/lint-skill.sh": f"TENANT_RE='{PATTERN}'\n",
            "packs/keys/README.md": "Public halves only.\n",
            "packs/keys/cosign.pub": PUBLIC_KEY,
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, files)
            self.assertEqual(guard.scan(root, PATTERN), [])

    def test_real_pattern_allows_the_generic_skill_name(self):
        ci = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        pattern = lint_report.layering_pattern(ci)
        files = {
            "packs/spoke-base/skills/client-skill-authoring/SKILL.md": "generic\n",
            "packs/keys/cosign.pub": PUBLIC_KEY,
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, files)
            self.assertEqual(guard.scan(root, pattern), [])

    def test_this_checkout_is_clean(self):
        ci = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        pattern = lint_report.layering_pattern(ci)
        self.assertEqual(guard.scan(ROOT, pattern), [])

    def test_tenants_directory_is_rejected(self):
        files = {"packs/tenants/pilot/pack.yaml": "name: pilot\n"}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, files)
            findings = guard.scan(root, PATTERN)
        self.assertTrue(any("tenant-path" in line for line in findings), findings)

    def test_tenant_prefixed_path_is_rejected(self):
        files = {"packs/spoke-base/tenant-pilot/pack.yaml": "name: pilot\n"}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, files)
            findings = guard.scan(root, PATTERN)
        self.assertTrue(any("tenant-path" in line for line in findings), findings)

    def test_slug_path_is_rejected(self):
        files = {"packs/spoke-base/acme-co/notes.md": "name: acme\n"}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, files)
            findings = guard.scan(root, PATTERN)
        self.assertTrue(any("tenant-path" in line for line in findings), findings)

    def test_unknown_department_is_rejected(self):
        files = {"packs/departments/other-seat/pack.yaml": "name: other\n"}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, files)
            findings = guard.scan(root, PATTERN)
        self.assertTrue(any("pack-layout" in line for line in findings), findings)

    def test_identifier_in_a_pack_file_is_rejected(self):
        files = {"packs/hub/pack.yaml": "note: client-acme-co\n"}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, files)
            findings = guard.scan(root, PATTERN)
        self.assertTrue(any("tenant-identifier" in line for line in findings), findings)

    def test_bare_slug_is_rejected(self):
        files = {"packs/hub/pack.yaml": "installed at acme-co\n"}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, files)
            findings = guard.scan(root, PATTERN)
        self.assertTrue(any("tenant-identifier" in line for line in findings), findings)

    def test_product_name_alone_is_not_an_identifier(self):
        ci = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        pattern = lint_report.layering_pattern(ci)
        files = {"packs/hub/pack.yaml": "The Brightwire hub pack.\n"}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, files)
            self.assertEqual(guard.scan(root, pattern), [])

    def test_denylist_file_may_carry_the_pattern(self):
        files = {"packs/tools/lint-skill.sh": f"TENANT_RE='{PATTERN}'\n"}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, files)
            self.assertEqual(guard.scan(root, PATTERN), [])

    def test_private_key_block_is_rejected_even_in_the_denylist(self):
        files = {
            "packs/tools/lint-skill.sh": "-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----\n"
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, files)
            findings = guard.scan(root, PATTERN)
        self.assertTrue(any("private-key" in line for line in findings), findings)

    def test_private_key_file_name_is_rejected(self):
        files = {"packs/spoke-base/id_rsa": "not a public key\n"}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, files)
            findings = guard.scan(root, PATTERN)
        self.assertTrue(any("private-key" in line for line in findings), findings)

    def test_public_key_without_header_is_rejected(self):
        files = {"packs/keys/cosign.pub": "not a key\n"}
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, files)
            findings = guard.scan(root, PATTERN)
        self.assertTrue(any("pack-key" in line for line in findings), findings)


class PackPublicGuardPrivateDenylistTest(unittest.TestCase):
    """SCRUB_DENYLIST set and unset, with fake values only."""

    FAKE = "# fake list for tests\n\nfakepilot-co\r\nzz-second-fake\n"

    def test_unset_or_empty_means_not_run(self):
        self.assertIsNone(guard.private_patterns({}))
        self.assertIsNone(guard.private_patterns({"SCRUB_DENYLIST": ""}))
        self.assertIsNone(guard.private_patterns({"SCRUB_DENYLIST": " \n"}))

    def test_set_value_reports_path_and_line_only(self):
        private = guard.private_patterns({"SCRUB_DENYLIST": self.FAKE})
        self.assertEqual(len(private), 2)
        files = {
            "packs/hub/pack.yaml": "name: hub\nowner: fakepilot-co ops\n",
            "packs/hub/fakepilot-co.md": "generic\n",
            "packs/tools/lint-skill.sh": f"TENANT_RE='{PATTERN}'\nX=zz-second-fake\n",
            "packs/hub-customer/pack.yaml": "name: hub-customer\n",
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, files)
            self.assertEqual(guard.scan(root, PATTERN), [])
            findings = guard.scan(root, PATTERN, private)
        self.assertEqual(
            sorted(f.split(" ", 1)[0] for f in findings),
            [
                "packs/hub/fakepilot-co.md:1:",
                "packs/hub/pack.yaml:2:",
                "packs/tools/lint-skill.sh:2:",
            ],
        )
        for line in findings:
            self.assertIn("private-identifier", line)
            self.assertNotIn("ops", line)
            self.assertNotIn("zz-second-fake", line)

    def test_set_but_unusable_fails_without_echoing(self):
        with self.assertRaises(ValueError):
            guard.private_patterns({"SCRUB_DENYLIST": "# comment only\n"})
        with self.assertRaises(ValueError) as bad:
            guard.private_patterns({"SCRUB_DENYLIST": "ok-fake\nfake-(unclosed"})
        self.assertIn("line 2", str(bad.exception))
        self.assertNotIn("unclosed", str(bad.exception))

    def test_main_notes_when_unset_and_checks_when_set(self):
        files = {"packs/hub/pack.yaml": "owner: fakepilot-co\n"}
        ci = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_tree(root, files)
            write_tree(root, {".github/workflows/ci.yml": ci})
            for value, code, expect in (
                (None, 0, "real-name check did not run"),
                (self.FAKE, 1, "packs/hub/pack.yaml:1:"),
                ("fake-(unclosed", 1, "line 1 is not a valid expression"),
            ):
                env = {k: v for k, v in os.environ.items() if k != "SCRUB_DENYLIST"}
                if value is not None:
                    env["SCRUB_DENYLIST"] = value
                out = io.StringIO()
                with mock.patch.dict(os.environ, env, clear=True):
                    with contextlib.redirect_stdout(out):
                        rc = guard.main(["--root", str(root)])
                self.assertEqual(rc, code, out.getvalue())
                self.assertIn(expect, out.getvalue())
                self.assertNotIn("unclosed", out.getvalue())
                self.assertNotIn("owner: fakepilot", out.getvalue())


if __name__ == "__main__":
    unittest.main()
