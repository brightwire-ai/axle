#!/usr/bin/env python3
"""Contracts for the lint suite. No tool install required."""

from __future__ import annotations

import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CI = ROOT / "ci"


def load_report():
    spec = importlib.util.spec_from_file_location("lint_report", CI / "lint_report.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


REPORT = load_report()


class LintContractTest(unittest.TestCase):
    def test_versions_are_pinned_and_shared(self):
        versions = (CI / "lint-versions.env").read_text(encoding="utf-8")
        for key in (
            "RUFF_VERSION=",
            "BIOME_VERSION=",
            "SHELLCHECK_VERSION=",
            "ACTIONLINT_VERSION=",
            "TFLINT_VERSION=",
            "TFLINT_RULESET_TERRAFORM_VERSION=",
            "YAMLLINT_VERSION=1.35.1",
        ):
            self.assertIn(key, versions)
        ruleset = [
            line.split("=", 1)[1].strip()
            for line in versions.splitlines()
            if line.startswith("TFLINT_RULESET_TERRAFORM_VERSION=")
        ][0]
        biome = [
            line.split("=", 1)[1].strip()
            for line in versions.splitlines()
            if line.startswith("BIOME_VERSION=")
        ][0]
        self.assertIn(
            f'version = "{ruleset}"',
            (ROOT / "terraform" / ".tflint.hcl").read_text(encoding="utf-8"),
        )
        self.assertIn(biome, (ROOT / "biome.json").read_text(encoding="utf-8"))

    def test_make_and_pre_commit_call_the_same_entry(self):
        makefile = (ROOT / "Makefile").read_text(encoding="utf-8")
        self.assertIn("\nlint: lint-tools\n", makefile)
        self.assertIn("\nlint-fix: lint-tools\n", makefile)
        pre_commit = (ROOT / ".pre-commit-config.yaml").read_text(encoding="utf-8")
        self.assertIn("entry: make lint", pre_commit)

    def test_ci_lint_job_is_blocking_and_skips_terraform_fmt(self):
        ci = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        self.assertIn(
            "github.event_name != 'pull_request' || !github.event.pull_request.draft",
            ci,
        )
        self.assertNotIn("lint (report only)", ci)
        self.assertNotIn("# axle-lint-report-only", ci)
        marker = "# axle-lint\n"
        self.assertEqual(ci.count(marker), 1)
        job = ci.split(marker, 1)[1]
        self.assertNotIn("continue-on-error", job)
        self.assertIn("run: make lint\n", job)
        self.assertNotIn("pull_request.draft", job)
        self.assertNotIn("terraform fmt", job)
        self.assertNotIn("terraform validate", job)
        terraform = (ROOT / ".github" / "workflows" / "terraform.yml").read_text(
            encoding="utf-8"
        )
        self.assertIn("terraform fmt -recursive -check -diff", terraform)
        self.assertNotIn("tflint", terraform)

    def test_layering_pattern_is_read_from_ci_and_not_copied(self):
        ci = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
        pattern = REPORT.layering_pattern(ci)
        self.assertIn(f"PATTERN='{pattern}'", ci)
        excludes = "':!docs/**' ':!.github/workflows/ci.yml'"
        self.assertIn(excludes, ci)
        script = (CI / "lint.sh").read_text(encoding="utf-8")
        self.assertIn(excludes, script)
        for path in (
            CI / "lint.sh",
            CI / "lint_report.py",
            CI / "lint-tools.sh",
            CI / "test_lint_suite.py",
        ):
            self.assertNotIn(pattern, path.read_text(encoding="utf-8"), path.name)

    def test_summary_counts_findings_and_stays_green_when_clean(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            (out / "status.tsv").write_text(
                "layering\t0\nruff-check\t1\nyamllint\t1\nshellcheck\t0\n",
                encoding="utf-8",
            )
            (out / "layering.out").write_text("layering ok\n", encoding="utf-8")
            (out / "ruff-check.out").write_text(
                '[{"code":"F401","filename":"services/control-api/src/a.py","location":{"row":4},'
                '"message":"unused"},'
                '{"code":"F401","filename":"tools/migrate/b.py","location":{"row":2},"message":"unused"}]',
                encoding="utf-8",
            )
            (out / "yamllint.out").write_text(
                "fleet-template/a.yaml:3:1: [error] syntax error (syntax)\n",
                encoding="utf-8",
            )
            (out / "shellcheck.out").write_text("[]\n", encoding="utf-8")
            rc, text = REPORT.build(out, Path(tmp))
        self.assertEqual(rc, 1)
        self.assertIn("| layering | 0 | ok |", text)
        self.assertIn("| ruff-check | 2 | findings |", text)
        self.assertIn("| yamllint | 1 | findings |", text)
        self.assertIn("| shellcheck | 0 | ok |", text)
        self.assertIn(
            "LINT_COUNTS layering=0 ruff-check=2 yamllint=1 shellcheck=0", text
        )
        self.assertIn("F401 (2)", text)
        self.assertIn("syntax (1)", text)

    def test_format_lines_and_absolute_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            out = Path(tmp) / "out"
            root.mkdir()
            out.mkdir()
            target = (root / "tools" / "b.py").resolve()
            (out / "status.tsv").write_text(
                "ruff-format\t1\nruff-check\t1\n",
                encoding="utf-8",
            )
            (out / "ruff-format.out").write_text(
                "services/a.py:1:1: unformatted: File would be reformatted\n"
                "1 file would be reformatted\n",
                encoding="utf-8",
            )
            (out / "ruff-check.out").write_text(
                '[{"code":"F401","filename":"'
                + str(target)
                + '","location":{"row":3},"message":"unused"}]',
                encoding="utf-8",
            )
            rc, text = REPORT.build(out, root)
        self.assertEqual(rc, 1)
        self.assertIn("| ruff-format | 1 | findings |", text)
        self.assertIn("tools/b.py:3: F401 unused", text)
        self.assertNotIn(str(root), text)

    def test_unparsed_failure_is_an_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            (out / "status.tsv").write_text("biome\t1\n", encoding="utf-8")
            (out / "biome.out").write_text("not json\n", encoding="utf-8")
            (out / "biome.err").write_text("unknown flag\n", encoding="utf-8")
            rc, text = REPORT.build(out, Path(tmp))
        self.assertEqual(rc, 1)
        self.assertIn("| biome | 0 | error |", text)
        self.assertIn("unknown flag", text)

    def test_tflint_init_forwards_github_token_without_printing_it(self):
        env = os.environ.copy()
        env.pop("GITHUB_TOKEN", None)
        env.pop("GH_TOKEN", None)
        result = subprocess.run(
            ["bash", str(CI / "test_lint_tools_token.sh")],
            check=False,
            capture_output=True,
            text=True,
            env=env,
        )
        self.assertEqual(
            result.returncode,
            0,
            result.stdout + result.stderr,
        )


if __name__ == "__main__":
    sys.exit(unittest.main())
