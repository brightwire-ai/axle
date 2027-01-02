#!/usr/bin/env python3
"""Contributor and maintainer sentences match .github/workflows/ci.yml.

Run: python3 -m unittest discover -s ci -p 'test_doc_accuracy.py'
"""

from __future__ import annotations

import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def read(rel: str) -> str:
    return (ROOT / rel).read_text(encoding="utf-8")


def job_blocks(ci: str) -> list[tuple[str, str]]:
    """Top-level jobs in ci.yml, each as (job id, block text)."""
    body = ci.split("\njobs:\n", 1)[1]
    blocks: list[tuple[str, str]] = []
    name = ""
    buf: list[str] = []
    for line in body.splitlines():
        if line.startswith("  ") and not line.startswith("   ") and line.endswith(":"):
            if name:
                blocks.append((name, "\n".join(buf)))
            name = line.strip()[:-1]
            buf = [line]
        elif name:
            buf.append(line)
    if name:
        blocks.append((name, "\n".join(buf)))
    return blocks


class CiWorkflowFactsTest(unittest.TestCase):
    """The claims the docs make are the workflow's own behavior."""

    def test_ci_runs_on_pull_requests_main_pushes_and_the_merge_queue(self):
        header = read(".github/workflows/ci.yml").split("\njobs:\n", 1)[0]
        self.assertIn("pull_request:", header)
        self.assertIn("branches: [main]", header)
        self.assertIn("merge_group:", header)
        self.assertIn("does not publish or deploy", header)

    def test_lint_is_the_only_job_without_a_draft_skip(self):
        ci = read(".github/workflows/ci.yml")
        always = [
            name for name, block in job_blocks(ci) if "pull_request.draft" not in block
        ]
        self.assertEqual(always, ["lint"])
        lint = dict(job_blocks(ci))["lint"]
        self.assertIn("run: make lint", lint)
        self.assertNotIn("continue-on-error", lint)
        self.assertIn("Branch protection is unchanged", lint)

    def test_ci_required_aggregator_covers_all_ci_jobs(self):
        ci = read(".github/workflows/ci.yml")
        jobs = dict(job_blocks(ci))
        self.assertIn("ci-required", jobs)
        agg = jobs["ci-required"]
        self.assertIn("name: ci required", agg)
        self.assertIn("pull_request.draft", agg)
        for job_id in jobs:
            if job_id == "ci-required":
                continue
            self.assertIn(f"- {job_id}", agg, f"ci-required must depend on {job_id}")


class DocAccuracyTest(unittest.TestCase):
    def test_readme_lint_job_is_blocking_and_not_required(self):
        checks = read("README.md").split("## Checks\n", 1)[1].split("\n## ", 1)[0]
        guide = read("ci/README.md")
        self.assertIn("fails when it exits non-zero", guide)
        self.assertIn("Branch protection is unchanged", guide)
        self.assertNotIn("report-only", checks)
        self.assertIn("fails the workflow", checks)
        self.assertIn("not yet a required check", checks)

    def test_maintainer_matches_draft_skip_and_main_pushes(self):
        text = read("MAINTAINER.md")
        self.assertNotIn("Pull-request checks only", text)
        self.assertNotIn(
            "Draft pull requests skip `.github/workflows/ci.yml`.",
            text,
        )
        self.assertNotIn(
            "Draft pull requests skip `.github/workflows/ci.yml` on purpose",
            text,
        )
        self.assertNotIn("merge-queue commits", text)
        self.assertNotIn("except `lint`", text)
        rows = [
            line
            for line in text.splitlines()
            if line.startswith("| `.github/workflows/ci.yml`")
        ]
        self.assertEqual(
            rows,
            [
                "| `.github/workflows/ci.yml` | Runs on pull requests, merge groups, "
                "and nightly/manual runs on `main`. It does not publish or deploy. "
                "Draft pull requests skip the non-lint check jobs |",
            ],
        )
        self.assertIn(
            "Draft pull requests skip the non-lint check jobs in "
            "`.github/workflows/ci.yml`, and `lint` still runs. "
            "Ready for review is what runs the skipped jobs.",
            text,
        )
        self.assertIn(
            "Draft pull requests skip the non-lint check jobs in "
            "`.github/workflows/ci.yml`; ready-for-review runs the rest.",
            text,
        )

    def test_cursor_rule_keeps_identifiers_in_fleet_repos(self):
        rule = read(".cursor/rules/axle.mdc")
        self.assertNotIn("belong in the fleet repositories and in `docs/`", rule)
        self.assertIn("live only in the fleet repositories", rule)
        self.assertIn("`example.com`", rule)


CANARY_PRDS = (
    "docs/prd/documentation-strategy-prd.md",
    "docs/prd/website-module-and-website-specialist-prd.md",
    "docs/prd/pageforge-module-prd.md",
    "docs/prd/gateway-templates-prd.md",
    "docs/prd/governance-policy-prd.md",
)


def _is_reference_list_line(line: str) -> bool:
    stripped = line.lstrip()
    if stripped.startswith("| Companion |") or stripped.startswith("| Parent |"):
        return True
    if stripped.startswith("- ") and "ADR-007" in line:
        return True
    return False


class CanaryAndOperatorsDocAccuracyTest(unittest.TestCase):
    """Current docs follow ADR-017 and the retired operators group."""

    def test_oauth_runbook_drops_legacy_operators_alias(self):
        text = read("docs/runbooks/axle-mcp-oauth.md")
        self.assertNotIn("legacy `operators`", text)
        self.assertNotIn("legacy operators", text)
        self.assertNotIn("(or the legacy", text)

    def test_prd_adr_007_hits_are_historical_or_reference_lists(self):
        leftovers: list[str] = []
        for rel in CANARY_PRDS:
            for lineno, line in enumerate(read(rel).splitlines(), 1):
                if "ADR-007" not in line:
                    continue
                historical = "historical" in line.lower() and "ADR-017" in line
                if historical or _is_reference_list_line(line):
                    continue
                leftovers.append(f"{rel}:{lineno}: {line}")
        self.assertEqual(leftovers, [])

    def test_governance_prd_current_role_text_drops_operators_alias(self):
        text = read("docs/prd/governance-policy-prd.md")
        self.assertNotIn(
            "The legacy `operators` group is the same role",
            text,
        )
        self.assertNotIn(
            "maps only `hub-admins` (and legacy `operators`)",
            text,
        )
        self.assertIn("hub-admin: [hub-admins]", text)
        self.assertNotIn("hub-admin: [hub-admins, operators]", text)
