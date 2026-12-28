#!/usr/bin/env python3
"""Validate .github/dependabot.yml ecosystems, weekly schedule, and grouping.

Run: python3 -m unittest discover -s ci -p 'test_dependabot_config.py'
"""

from __future__ import annotations

import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
DEPENDABOT_PATH = ROOT / ".github" / "dependabot.yml"

NPM_MAJOR_GROUPS = {
    "npm-major-zod": {
        "patterns": ["zod"],
        "update-types": ["major"],
    },
    "npm-major-typescript": {
        "patterns": ["typescript"],
        "update-types": ["major"],
    },
    "npm-major-types-node": {
        "patterns": ["@types/node"],
        "update-types": ["major"],
    },
}


def _entry_directories(entry: dict) -> list[str]:
    if "directories" in entry:
        directories = entry.get("directories") or []
        return list(directories) if isinstance(directories, list) else []
    if "directory" in entry:
        return [entry["directory"]]
    return []


def _ignore_versions(entry: dict, dependency_name: str) -> list[str]:
    versions: list[str] = []
    for rule in entry.get("ignore") or []:
        if rule.get("dependency-name") == dependency_name:
            versions.extend(rule.get("versions") or [])
    return versions


class DependabotConfigTest(unittest.TestCase):
    """Ensure .github/dependabot.yml satisfies issue #1677 acceptance criteria."""

    def test_dependabot_config_exists_and_is_valid(self):
        self.assertTrue(
            DEPENDABOT_PATH.is_file(),
            f"Missing {DEPENDABOT_PATH.relative_to(ROOT)}",
        )
        data = yaml.safe_load(DEPENDABOT_PATH.read_text(encoding="utf-8"))
        self.assertIsInstance(data, dict)
        self.assertEqual(data.get("version"), 2)

        updates = data.get("updates")
        self.assertIsInstance(updates, list)

        seen_ecosystems = set()
        for entry in updates:
            ecosystem = entry.get("package-ecosystem")
            seen_ecosystems.add(ecosystem)
            schedule = entry.get("schedule") or {}
            self.assertEqual(
                schedule.get("interval"),
                "weekly",
                f"{ecosystem} must use weekly schedule",
            )
            groups = entry.get("groups")
            self.assertIsInstance(
                groups,
                dict,
                f"{ecosystem} must define grouped weekly updates",
            )
            self.assertTrue(groups, f"{ecosystem} groups must not be empty")

            directories = _entry_directories(entry)
            self.assertTrue(
                directories,
                f"{ecosystem} must specify directory or directories",
            )
            for directory in directories:
                if "*" not in directory:
                    rel = directory.lstrip("/")
                    target = ROOT / rel if rel else ROOT
                    self.assertTrue(
                        target.is_dir(),
                        f"{ecosystem} directory does not exist: {directory}",
                    )

        for ecosystem in ("npm", "pip", "docker", "github-actions"):
            self.assertIn(ecosystem, seen_ecosystems, f"Missing ecosystem: {ecosystem}")

    def test_dependabot_hygiene_guards(self):
        data = yaml.safe_load(DEPENDABOT_PATH.read_text(encoding="utf-8"))
        updates = data["updates"]
        docker_entries = [
            entry for entry in updates if entry.get("package-ecosystem") == "docker"
        ]
        docker_dirs = []
        for entry in docker_entries:
            docker_dirs.extend(_entry_directories(entry))
        self.assertNotIn(
            "/services/render-gotenberg",
            docker_dirs,
            "render-gotenberg digest must stay paired with charts/axle-hub/values.yaml",
        )

        npm_entries = [
            entry for entry in updates if entry.get("package-ecosystem") == "npm"
        ]
        self.assertTrue(npm_entries, "npm must define at least one update entry")

        npm_dirs: list[str] = []
        for npm_entry in npm_entries:
            npm_dirs.extend(_entry_directories(npm_entry))
            groups = npm_entry.get("groups") or {}
            self.assertNotIn(
                "npm-majors-other",
                groups,
                "npm must not use a wildcard npm-majors-other catch-all group",
            )
            for group_name, group in groups.items():
                update_types = group.get("update-types") or []
                patterns = group.get("patterns") or []
                self.assertFalse(
                    update_types == ["major"] and "*" in patterns,
                    f"{group_name} must not group unrelated npm majors with patterns '*'",
                )

            npm_group = groups.get("npm-dependencies") or {}
            self.assertEqual(
                npm_group.get("update-types"),
                ["minor", "patch"],
                "npm-dependencies group must restrict update-types to minor and patch",
            )
            for group_name, expected in NPM_MAJOR_GROUPS.items():
                group = groups.get(group_name) or {}
                self.assertEqual(
                    group.get("patterns"),
                    expected["patterns"],
                    f"{group_name} must group matching npm majors across directories",
                )
                self.assertEqual(
                    group.get("update-types"),
                    expected["update-types"],
                    f"{group_name} must restrict update-types to major",
                )

            self.assertIn(
                ">= 26.0.0",
                _ignore_versions(npm_entry, "puppeteer"),
                "npm must ignore puppeteer >= 26.0.0 while @mermaid-js/mermaid-cli requires peer ^25.0.0",
            )

        self.assertEqual(
            len(npm_dirs),
            len(set(npm_dirs)),
            "npm directories must not overlap across update entries",
        )

        pulse_entries = [
            entry
            for entry in npm_entries
            if _entry_directories(entry) == ["/services/pulse"]
        ]
        self.assertEqual(
            len(pulse_entries),
            1,
            "typescript >= 7.0.0 must be ignored only on a dedicated /services/pulse npm entry",
        )
        self.assertIn(
            ">= 7.0.0",
            _ignore_versions(pulse_entries[0], "typescript"),
            "pulse npm entry must ignore typescript >= 7.0.0 while typescript-eslint does not support TS 7",
        )
        self.assertIn(
            ">= 5.0.0",
            _ignore_versions(pulse_entries[0], "vitest"),
            "pulse npm entry must ignore vitest >= 5.0.0 until paired with @vitest/coverage-v8 and Node range review (#2817)",
        )
        self.assertIn(
            ">= 5.0.0",
            _ignore_versions(pulse_entries[0], "@vitest/coverage-v8"),
            "pulse npm entry must ignore @vitest/coverage-v8 >= 5.0.0 in lockstep with vitest (#2817)",
        )
        self.assertIn(
            ">= 10.0.0",
            _ignore_versions(pulse_entries[0], "eslint"),
            "pulse npm entry must ignore eslint >= 10.0.0 while eslint-config-next plugins stop at ESLint 9 (#2854)",
        )
        self.assertIn(
            ">= 8.0.0",
            _ignore_versions(pulse_entries[0], "@google-cloud/storage"),
            "pulse npm entry must ignore @google-cloud/storage >= 8.0.0 until lib/objects/gcs.ts migrates (#2855)",
        )
        self.assertIn(
            ">= 31.0.0",
            _ignore_versions(pulse_entries[0], "jsdom"),
            "pulse npm entry must ignore jsdom >= 31.0.0 while lib/brand/cascade.test.ts fails (#2856)",
        )
        self.assertIn(
            ">= 25.0.0",
            _ignore_versions(pulse_entries[0], "@types/node"),
            "pulse npm entry must ignore @types/node >= 25.0.0 to match node:24 runtime (#2814)",
        )

        isolation_entries = [
            entry
            for entry in npm_entries
            if _entry_directories(entry) == ["/tools/isolation"]
        ]
        self.assertEqual(
            len(isolation_entries),
            1,
            "@openclaw/* must be ignored only on a dedicated /tools/isolation npm entry",
        )
        self.assertTrue(
            any(
                rule.get("dependency-name") == "@openclaw/*" and "versions" not in rule
                for rule in (isolation_entries[0].get("ignore") or [])
            ),
            "isolation npm entry must ignore all @openclaw/* updates paired with OPENCLAW_VERSION (#2820)",
        )

        crm_entries = [
            entry
            for entry in npm_entries
            if _entry_directories(entry) == ["/services/mcp/crm"]
        ]
        self.assertEqual(
            len(crm_entries),
            1,
            "zod >= 4.0.0 must be ignored only on a dedicated /services/mcp/crm npm entry",
        )
        self.assertIn(
            ">= 4.0.0",
            _ignore_versions(crm_entries[0], "zod"),
            "crm npm entry must ignore zod >= 4.0.0 while z.record(z.any()) still breaks on zod 4",
        )
        self.assertIn(
            ">= 25.0.0",
            _ignore_versions(crm_entries[0], "@types/node"),
            "crm npm entry must ignore @types/node >= 25.0.0 to match node:24 runtime (#2810, #2849)",
        )

        for npm_entry in npm_entries:
            directories = _entry_directories(npm_entry)
            if directories != ["/services/pulse"]:
                self.assertNotIn(
                    ">= 7.0.0",
                    _ignore_versions(npm_entry, "typescript"),
                    "typescript >= 7.0.0 ignore must stay scoped to /services/pulse",
                )
                self.assertNotIn(
                    ">= 5.0.0",
                    _ignore_versions(npm_entry, "vitest"),
                    "vitest >= 5.0.0 ignore must stay scoped to /services/pulse",
                )
                self.assertNotIn(
                    ">= 5.0.0",
                    _ignore_versions(npm_entry, "@vitest/coverage-v8"),
                    "@vitest/coverage-v8 >= 5.0.0 ignore must stay scoped to /services/pulse",
                )
                self.assertNotIn(
                    ">= 10.0.0",
                    _ignore_versions(npm_entry, "eslint"),
                    "eslint >= 10.0.0 ignore must stay scoped to /services/pulse",
                )
                self.assertNotIn(
                    ">= 8.0.0",
                    _ignore_versions(npm_entry, "@google-cloud/storage"),
                    "@google-cloud/storage >= 8.0.0 ignore must stay scoped to /services/pulse",
                )
                self.assertNotIn(
                    ">= 31.0.0",
                    _ignore_versions(npm_entry, "jsdom"),
                    "jsdom >= 31.0.0 ignore must stay scoped to /services/pulse",
                )
            if directories not in (["/services/pulse"], ["/services/mcp/crm"]):
                self.assertNotIn(
                    ">= 25.0.0",
                    _ignore_versions(npm_entry, "@types/node"),
                    "@types/node >= 25.0.0 ignore must stay scoped to /services/pulse and /services/mcp/crm",
                )
            if directories != ["/tools/isolation"]:
                self.assertFalse(
                    any(
                        rule.get("dependency-name") == "@openclaw/*"
                        for rule in (npm_entry.get("ignore") or [])
                    ),
                    "@openclaw/* ignore must stay scoped to /tools/isolation",
                )
            if directories != ["/services/mcp/crm"]:
                self.assertNotIn(
                    ">= 4.0.0",
                    _ignore_versions(npm_entry, "zod"),
                    "zod >= 4.0.0 ignore must stay scoped to /services/mcp/crm",
                )


if __name__ == "__main__":
    unittest.main()
