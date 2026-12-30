#!/usr/bin/env python3
"""License metadata, community files, and the third-party license report."""

from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

import license_audit
from lint_report import layering_pattern

ROOT = Path(__file__).resolve().parents[1]
COMMUNITY = ("CONTRIBUTING.md", "SECURITY.md", "CODE_OF_CONDUCT.md")
ADVISORY = "https://github.com/brightwire-ai/axle/security/advisories/new"


def tracked_package_jsons() -> list[Path]:
    return [path for path in ROOT.rglob("package.json") if not _ignored(path)]


def tracked_pyprojects() -> list[Path]:
    return [path for path in ROOT.rglob("pyproject.toml") if not _ignored(path)]


def tracked_dockerfiles() -> list[Path]:
    files = list(ROOT.rglob("Dockerfile"))
    files.extend(ROOT.rglob("Dockerfile.*"))
    return [path for path in files if not _ignored(path) and path.is_file()]


def _ignored(path: Path) -> bool:
    return bool({".tools", "node_modules", ".git"} & set(path.parts))


class LicenseClassifyTest(unittest.TestCase):
    def test_copyleft_and_unknown_are_not_permissive(self) -> None:
        self.assertEqual(license_audit.classify("AGPL-3.0-or-later"), "nonpermissive")
        self.assertEqual(license_audit.classify("GPL-3.0-only"), "nonpermissive")
        self.assertEqual(license_audit.classify("LGPL-3.0-or-later"), "nonpermissive")
        self.assertEqual(license_audit.classify("SSPL-1.0"), "nonpermissive")
        self.assertEqual(license_audit.classify("BUSL-1.1"), "nonpermissive")
        self.assertEqual(
            license_audit.classify("Apache-2.0 AND LGPL-3.0-or-later"),
            "nonpermissive",
        )
        self.assertEqual(license_audit.classify(""), "unknown")
        self.assertEqual(license_audit.classify("SEE LICENSE IN README.md"), "unknown")
        self.assertEqual(license_audit.classify("MPL-2.0"), "unknown")

    def test_permissive_and_dual_or(self) -> None:
        self.assertEqual(license_audit.classify("MIT"), "permissive")
        self.assertEqual(license_audit.classify("Apache-2.0"), "permissive")
        self.assertEqual(license_audit.classify("(MIT OR CC0-1.0)"), "permissive")
        self.assertEqual(
            license_audit.classify("(MIT OR GPL-3.0-or-later)"),
            "dual-permissive",
        )
        self.assertEqual(
            license_audit.classify("(MPL-2.0 OR Apache-2.0)"),
            "dual-permissive",
        )


class LicenseMetadataTest(unittest.TestCase):
    def test_package_json_declares_apache(self) -> None:
        paths = tracked_package_jsons()
        self.assertGreaterEqual(len(paths), 40)
        missing = []
        for path in paths:
            data = json.loads(path.read_text(encoding="utf-8"))
            if data.get("license") != "Apache-2.0":
                missing.append(str(path.relative_to(ROOT)))
        self.assertEqual(missing, [])

    def test_pyproject_declares_apache(self) -> None:
        paths = tracked_pyprojects()
        self.assertGreaterEqual(len(paths), 2)
        missing = []
        for path in paths:
            text = path.read_text(encoding="utf-8")
            if 'license = "Apache-2.0"' not in text:
                missing.append(str(path.relative_to(ROOT)))
        self.assertEqual(missing, [])

    def test_dockerfiles_label_licenses(self) -> None:
        paths = tracked_dockerfiles()
        self.assertGreaterEqual(len(paths), 30)
        missing = []
        for path in paths:
            rel = str(path.relative_to(ROOT))
            text = path.read_text(encoding="utf-8")
            expected = license_audit.image_label_value(rel)
            needle = f'{license_audit.IMAGE_LABEL}="{expected}"'
            if needle not in text:
                missing.append(rel)
        self.assertEqual(missing, [])

    def test_label_helper_adds_a_final_stage_label(self) -> None:
        text = 'FROM scratch AS build\nLABEL org.opencontainers.image.title="old"\nFROM scratch\n'
        updated = license_audit.ensure_image_label(text, "Apache-2.0")
        self.assertIn('org.opencontainers.image.licenses="Apache-2.0"', updated)
        self.assertGreater(
            updated.rfind("licenses"),
            updated.rfind("FROM scratch\n"),
        )

    def test_package_json_helper_inserts_apache(self) -> None:
        original = '{\n  "name": "example",\n  "version": "1.0.0"\n}\n'
        updated = license_audit.ensure_package_json_license(original)
        self.assertEqual(json.loads(updated)["license"], "Apache-2.0")
        self.assertEqual(
            license_audit.ensure_package_json_license(updated),
            updated,
        )
        only_type = '{\n  "type": "module"\n}\n'
        updated_type = license_audit.ensure_package_json_license(only_type)
        self.assertEqual(json.loads(updated_type)["license"], "Apache-2.0")
        self.assertEqual(json.loads(updated_type)["type"], "module")

    def test_pyproject_helper_stays_in_the_project_table(self) -> None:
        text = (
            '[project]\nname = "x"\nversion = "0.1.0"\n'
            'description = "d"\n\n[tool.pytest.ini_options]\naddopts = "-q"\n'
        )
        updated = license_audit.ensure_pyproject_license(text)
        self.assertIn('version = "0.1.0"\nlicense = "Apache-2.0"\n', updated)
        self.assertLess(updated.index("license"), updated.index("[tool.pytest"))


class CommunityFilesTest(unittest.TestCase):
    def test_three_files_exist_and_readme_links_them(self) -> None:
        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        for name in COMMUNITY:
            path = ROOT / name
            self.assertTrue(path.is_file(), name)
            self.assertIn(f"]({name})", readme)

    def test_security_routes_to_private_reporting(self) -> None:
        text = (ROOT / "SECURITY.md").read_text(encoding="utf-8")
        self.assertIn(ADVISORY, text)
        self.assertIn("Do not open a public issue", text)
        self.assertIn("current stable tag", text)
        self.assertIn("previous stable tag", text)
        lowered = text.lower()
        self.assertNotIn("open a public issue to report", lowered)
        self.assertNotIn("file a public security issue", lowered)

    def test_code_of_conduct_is_covenant_with_the_enforcement_contact(self) -> None:
        text = (ROOT / "CODE_OF_CONDUCT.md").read_text(encoding="utf-8")
        self.assertIn("Contributor Covenant", text)
        self.assertIn("version 2.1", text)
        self.assertIn("conduct@brightwire.ai", text)
        self.assertNotIn("TODO(Casey)", text)

    def test_contributing_covers_the_issue_scope(self) -> None:
        text = (ROOT / "CONTRIBUTING.md").read_text(encoding="utf-8")
        self.assertIn("bug.yml", text)
        self.assertIn("feature.yml", text)
        self.assertIn("deploy-support.yml", text)
        self.assertIn("git commit -s", text)
        self.assertIn("Signed-off-by", text)
        self.assertIn("Casey", text)
        self.assertIn("fork", text.lower())
        self.assertIn("pull_request_target", text)
        self.assertIn(ADVISORY, text)

    def test_new_community_files_have_no_tenant_identifiers(self) -> None:
        pattern = layering_pattern(
            (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        )
        denylist = re.compile(pattern)
        paths = [ROOT / name for name in COMMUNITY]
        paths.append(ROOT / "NOTICE")
        paths.append(ROOT / "docs/legal/third-party-licenses.md")
        paths.append(ROOT / ".github/workflows/dco.yml")
        for path in paths:
            text = path.read_text(encoding="utf-8")
            self.assertIsNone(denylist.search(text), path)


class LicenseReportTest(unittest.TestCase):
    def test_report_lists_every_nonpermissive_npm_package(self) -> None:
        report = (ROOT / "docs/legal/third-party-licenses.md").read_text(
            encoding="utf-8"
        )
        packages = license_audit.scan_npm(ROOT)
        self.assertGreaterEqual(len(packages), 1)
        missing = [
            package.name for package in packages if f"`{package.name}`" not in report
        ]
        self.assertEqual(missing, [])
        self.assertNotIn("TODO(Casey)", report)
        self.assertIn("Decided 2026-12-07", report)
        for issue in ("#1673", "#1674", "#1676", "#1734", "#1765"):
            self.assertIn(issue, report)

    def test_report_covers_python_and_module_upstreams(self) -> None:
        report = (ROOT / "docs/legal/third-party-licenses.md").read_text(
            encoding="utf-8"
        )
        for needle in (
            "psycopg",
            "psycopg2-binary",
            "BUSL-1.1",
            "AGPL-3.0",
            "valkey/valkey:8-alpine",
            "SSPL",
            "Open WebUI",
            "PLANKA",
            "mattermost-enterprise-edition",
            "claude-code",
            "@openclaw/mattermost",
            "@openclaw/msteams",
            "mariadb-client",
            "mupdf",
            "apache-arrow",
        ):
            self.assertIn(needle, report, needle)

    def test_notice_reproduces_the_apache_arrow_notice(self) -> None:
        notice = (ROOT / "NOTICE").read_text(encoding="utf-8")
        self.assertIn("apache-arrow", notice)
        self.assertIn("Apache Arrow JavaScript", notice)
        self.assertIn("Apache Software Foundation", notice)


# Optional platform packages whose lockfile license is LGPL or
# Apache-2.0 AND LGPL. The linux image installs only the package whose
# os/cpu/libc match the build; the others stay in the lockfile.
_LGPL_SHARP_LOCKS = (
    "services/pulse/package-lock.json",
    "services/mcp/image-gen/package-lock.json",
    "services/site-builder/kit/package-lock.json",
)
_SHARP_LIBVIPS = "https://github.com/lovell/sharp-libvips"
_SHARP_SOURCE = "https://github.com/lovell/sharp"
_LIBVIPS_SOURCE = "https://github.com/libvips/libvips"
_PSYCOPG3_SOURCE = "https://github.com/psycopg/psycopg"
_PSYCOPG2_SOURCE = "https://github.com/psycopg/psycopg2"


def _sharp_lgpl_rows() -> list[tuple[str, str, str]]:
    """(package, version, license) for libvips and the AND-licensed builds."""
    rows: list[tuple[str, str, str]] = []
    for rel in _LGPL_SHARP_LOCKS:
        packages = json.loads((ROOT / rel).read_text(encoding="utf-8"))["packages"]
        for key, meta in packages.items():
            name = key.removeprefix("node_modules/")
            if name == key or "/node_modules/" in name:
                continue
            if not (
                name.startswith("@img/sharp-libvips-")
                or name.startswith("@img/sharp-win32-")
                or name == "@img/sharp-wasm32"
            ):
                continue
            rows.append((name, meta["version"], meta["license"]))
    return rows


def _requirement_pin(rel: str, name: str) -> str:
    for line in (ROOT / rel).read_text(encoding="utf-8").splitlines():
        body = line.split("#", 1)[0].strip()
        if body.startswith(name + "=="):
            return body.split("==", 1)[1].strip()
    raise AssertionError(f"{name} is not pinned in {rel}")


class LgplNoticeTest(unittest.TestCase):
    def test_notice_lists_sharp_libvips_from_the_lockfiles(self) -> None:
        notice = (ROOT / "NOTICE").read_text(encoding="utf-8")
        rows = _sharp_lgpl_rows()
        self.assertGreaterEqual(len(rows), 20)
        versions = sorted({version for _name, version, _lic in rows})
        licenses = sorted({lic for _name, _version, lic in rows})
        self.assertIn("1.2.4", versions)
        self.assertIn("1.3.3", versions)
        self.assertIn("0.34.5", versions)
        self.assertIn("0.35.4", versions)
        self.assertIn("LGPL-3.0-or-later", licenses)
        self.assertIn("Apache-2.0 AND LGPL-3.0-or-later", licenses)
        self.assertIn("Apache-2.0 AND LGPL-3.0-or-later AND MIT", licenses)
        for version in versions:
            self.assertIn(version, notice, version)
        for lic in licenses:
            self.assertIn(lic, notice, lic)
        for needle in (
            "@img/sharp-libvips-",
            "@img/sharp-win32-",
            "@img/sharp-wasm32",
            _SHARP_LIBVIPS,
            _SHARP_SOURCE,
            _LIBVIPS_SOURCE,
            "SHARP_FORCE_GLOBAL_LIBVIPS",
            "8.17.3",
            "8.18.6",
            "README.md",
        ):
            self.assertIn(needle, notice, needle)
        for rel in _LGPL_SHARP_LOCKS:
            self.assertIn(rel, notice, rel)
        report = (ROOT / "docs/legal/third-party-licenses.md").read_text(
            encoding="utf-8"
        )
        self.assertIn("## LGPL", report)
        self.assertIn("LGPL section of [NOTICE](../../NOTICE)", report)
        self.assertIn("node_modules/sharp", report)
        self.assertIn("`LICENSE` or `COPYING`", report)

    def test_notice_lists_psycopg_from_the_requirement_pins(self) -> None:
        notice = (ROOT / "NOTICE").read_text(encoding="utf-8")
        psycopg = _requirement_pin(
            "services/memory-archive/requirements.txt",
            "psycopg[binary]",
        )
        psycopg2 = _requirement_pin(
            "services/rag-api/requirements.txt",
            "psycopg2-binary",
        )
        self.assertEqual(psycopg, "3.3.10")
        self.assertEqual(psycopg2, "2.9.13")
        for needle in (
            "psycopg-binary",
            psycopg,
            "psycopg2-binary",
            psycopg2,
            "LGPL with exceptions",
            _PSYCOPG3_SOURCE,
            _PSYCOPG2_SOURCE,
            "LICENSE.txt",
            "COPYING.LESSER",
            "/opt/py",
            "https://www.gnu.org/licenses/",
        ):
            self.assertIn(needle, notice, needle)

    def test_js_trace_drops_license_files_the_graph_does_not_import(self) -> None:
        # Same shape as @vercel/nft on a Next.js standalone build: a file is
        # kept only when some imported module reaches it. LICENSE and the
        # libvips README are not imported.
        imported = {"lib/index.js", "lib/libvips-cpp.so.8.17.3"}
        published = imported | {"README.md", "package.json", "LICENSE"}
        traced = published & imported
        self.assertNotIn("LICENSE", traced)
        self.assertNotIn("README.md", traced)

    def test_pulse_copies_sharp_packages_after_the_standalone_trace(self) -> None:
        text = (ROOT / "services/pulse/Dockerfile").read_text(encoding="utf-8")
        standalone = text.index("COPY --from=builder /app/.next/standalone")
        sharp = text.index("COPY --from=builder /app/node_modules/sharp ")
        img = text.index("COPY --from=builder /app/node_modules/@img ")
        self.assertGreater(sharp, standalone)
        self.assertGreater(img, standalone)
        self.assertNotIn("node_modules/mupdf", text)

    def test_other_images_ship_the_tree_that_holds_the_license_file(self) -> None:
        image_gen = (ROOT / "services/mcp/image-gen/Dockerfile").read_text(
            encoding="utf-8"
        )
        self.assertIn("COPY --from=build /app/node_modules ./node_modules", image_gen)
        site = (ROOT / "services/site-builder/Dockerfile").read_text(encoding="utf-8")
        self.assertIn(
            "COPY --from=deps /app/kit/node_modules /app/kit/node_modules",
            site,
        )
        memory = (ROOT / "services/memory-archive/Dockerfile").read_text(
            encoding="utf-8"
        )
        self.assertIn("COPY --from=service /opt/py /opt/py", memory)
        self.assertNotIn("dist-info", memory)
        rag = (ROOT / "services/rag-api/Dockerfile").read_text(encoding="utf-8")
        final = rag[rag.rfind("\nFROM ") :]
        self.assertIn("pip install", final)
        self.assertIn("requirements.txt", final)
        self.assertNotIn("dist-info", rag)


# npm uses lockfile libc to skip the native variant that does not match the
# host. Dropping the field makes npm ci install both glibc and musl builds.
_OPENCLAW_LINUX_NATIVE = (
    "node_modules/@openclaw/fs-safe-linux-arm64-gnu",
    "node_modules/@openclaw/fs-safe-linux-arm64-musl",
    "node_modules/@openclaw/fs-safe-linux-x64-gnu",
    "node_modules/@openclaw/fs-safe-linux-x64-musl",
    "node_modules/@openclaw/proc-safe-linux-arm64-gnu",
    "node_modules/@openclaw/proc-safe-linux-arm64-musl",
    "node_modules/@openclaw/proc-safe-linux-x64-gnu",
    "node_modules/@openclaw/proc-safe-linux-x64-musl",
)


class IsolationLockfileLibcTest(unittest.TestCase):
    def test_openclaw_linux_natives_keep_libc(self) -> None:
        lock = json.loads(
            (ROOT / "tools/isolation/package-lock.json").read_text(encoding="utf-8")
        )
        packages = lock["packages"]
        for name in _OPENCLAW_LINUX_NATIVE:
            self.assertIn(name, packages, name)
            expected = ["musl"] if name.endswith("-musl") else ["glibc"]
            self.assertEqual(packages[name].get("libc"), expected, name)


if __name__ == "__main__":
    unittest.main()
