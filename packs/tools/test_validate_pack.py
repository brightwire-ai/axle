#!/usr/bin/env python3
"""Persona seed tool-policy checks in validate-pack.py."""

from __future__ import annotations

import importlib.util
import os
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
VALIDATE = Path(__file__).resolve().parent / "validate-pack.py"


def load_validate_pack():
    spec = importlib.util.spec_from_file_location("validate_pack", VALIDATE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class PersonaSeedToolPolicyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.vp = load_validate_pack()

    def test_reports_seed_entries_with_no_tool_policy_or_without_workspace_only(self):
        findings = self.vp.persona_seed_tool_findings(
            """
            {
              entries: {
                main: { name: "Assistant" },
                engineering: {
                  name: "Engineering",
                  tools: { allow: ["read"], deny: ["exec"] },
                },
                reviewer: {
                  name: "Reviewer",
                  tools: {
                    allow: ["read"],
                    fs: { workspaceOnly: true },
                  },
                },
              },
            }
            """
        )
        joined = "\n".join(findings)
        self.assertIn("main", joined)
        self.assertIn("no tool policy block", joined)
        self.assertIn("engineering", joined)
        self.assertIn("fs.workspaceOnly", joined)
        self.assertNotIn("reviewer", joined)

    def test_accepts_a_complete_seed_entry(self):
        findings = self.vp.persona_seed_tool_findings(
            """
            {
              entries: {
                main: {
                  name: "Assistant",
                  tools: {
                    allow: ["read"],
                    fs: { workspaceOnly: true },
                  },
                },
              },
            }
            """
        )
        self.assertEqual(findings, [])

    def test_default_mode_warns_and_strict_mode_fails(self):
        pack = ROOT / "packs" / "departments" / "sales"
        default = subprocess.run(
            [sys.executable, str(VALIDATE), str(pack)],
            check=False,
            capture_output=True,
            text=True,
        )
        self.assertEqual(default.returncode, 0, default.stderr)
        self.assertIn("no tool policy block", default.stderr)
        self.assertIn("warning", default.stderr.lower())

        strict_flag = subprocess.run(
            [sys.executable, str(VALIDATE), str(pack), "--strict-persona-tools"],
            check=False,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(strict_flag.returncode, 0)
        self.assertIn("no tool policy block", strict_flag.stderr)

        env = os.environ.copy()
        env["AXLE_VALIDATE_PACK_STRICT_PERSONA_TOOLS"] = "1"
        strict_env = subprocess.run(
            [sys.executable, str(VALIDATE), str(pack)],
            check=False,
            capture_output=True,
            text=True,
            env=env,
        )
        self.assertNotEqual(strict_env.returncode, 0)
        self.assertIn("no tool policy block", strict_env.stderr)

    def test_complete_pack_seed_stays_clean(self):
        pack = ROOT / "packs" / "spoke-base"
        result = subprocess.run(
            [sys.executable, str(VALIDATE), str(pack)],
            check=False,
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("no tool policy block", result.stderr)
        self.assertNotIn("fs.workspaceOnly", result.stderr)


if __name__ == "__main__":
    unittest.main()
