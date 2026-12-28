#!/usr/bin/env python3
"""Public-surface checks for the generic packs copied onto main.

The copied tree must not ship the legacy brand map, private issue shorthand
(`axle #N` and the same shape for the packs repo or a fleet repo), or a
personal maintainer handle. The vendored engineering skills must be named in
the third-party license report.
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PACKS = ROOT / "packs"
LICENSE_REPORT = ROOT / "docs" / "legal" / "third-party-licenses.md"
LEGACY_MAP = (
    PACKS
    / "departments"
    / "marketing"
    / "skills"
    / "marketing-diagram-svg"
    / "references"
    / "tokens.legacy-brightwire-map.json"
)
THIS_FILE = Path(__file__).resolve()

# Shorthand that points at a private pull request or issue. A full
# https://github.com/brightwire-ai/axle/... URL is not this pattern.
CITATION = re.compile(
    r"(?<![\w/])(?:axle|agent-packs|fleet)\s*#\d+|brightwire-ai/axle#\d+"
)
HANDLE = re.compile(r"(?<![\w-])@casey\b")
TEXT_SUFFIXES = {
    ".md",
    ".yaml",
    ".yml",
    ".json",
    ".json5",
    ".py",
    ".sh",
    ".txt",
    ".html",
    ".svg",
    ".cjs",
    ".mjs",
    ".js",
}


def pack_texts():
    for path in PACKS.rglob("*"):
        if not path.is_file() or path.resolve() == THIS_FILE:
            continue
        if path.suffix.lower() not in TEXT_SUFFIXES:
            continue
        yield path, path.read_text(encoding="utf-8", errors="replace")


class PublicPackScrubTest(unittest.TestCase):
    def test_legacy_brand_map_is_absent(self) -> None:
        self.assertFalse(LEGACY_MAP.exists(), LEGACY_MAP)
        needle = LEGACY_MAP.name
        hits = [
            str(path.relative_to(ROOT)) for path, text in pack_texts() if needle in text
        ]
        self.assertEqual(hits, [])

    def test_no_private_issue_shorthand_under_packs(self) -> None:
        hits = []
        for path, text in pack_texts():
            for match in CITATION.finditer(text):
                hits.append(f"{path.relative_to(ROOT)}: {match.group(0)}")
        self.assertEqual(hits, [])

    def test_no_personal_maintainer_handle_under_packs(self) -> None:
        hits = []
        for path, text in pack_texts():
            for match in HANDLE.finditer(text):
                hits.append(f"{path.relative_to(ROOT)}: {match.group(0)}")
        self.assertEqual(hits, [])

    def test_vendored_skills_are_in_the_license_report(self) -> None:
        report = LICENSE_REPORT.read_text(encoding="utf-8")
        self.assertIn("LICENSE.mattpocock", report)
        self.assertIn("VENDORED.md", report)
        self.assertIn("mattpocock/skills", report)
        self.assertIn("MIT", report)


if __name__ == "__main__":
    unittest.main()
