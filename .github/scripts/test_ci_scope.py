#!/usr/bin/env python3
"""Unit and workflow-contract tests for ci_scope.py and Actions cost controls."""

from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WORKFLOWS = ROOT / ".github" / "workflows"


def _job_blocks(workflow: str) -> dict[str, str]:
    body = workflow.split("\njobs:\n", 1)[1]
    blocks: dict[str, str] = {}
    name = ""
    buf: list[str] = []
    for line in body.splitlines():
        if line.startswith("  ") and not line.startswith("   ") and line.endswith(":"):
            if name:
                blocks[name] = "\n".join(buf)
            name = line.strip()[:-1]
            buf = [line]
        elif name:
            buf.append(line)
    if name:
        blocks[name] = "\n".join(buf)
    return blocks


class CiScopeUnitTest(unittest.TestCase):
    def test_is_docs_only_paths(self) -> None:
        import ci_scope

        self.assertTrue(
            ci_scope.is_docs_only(["docs/prd/example.md", "docs/runbooks/foo.md"])
        )
        self.assertTrue(ci_scope.is_docs_only(["docs/adr/ADR-001.md"]))
        # Empty diff fails safe -> full suite.
        self.assertFalse(ci_scope.is_docs_only([]))
        # docs/templates/** is read by chart tests -> must run full suite.
        self.assertFalse(
            ci_scope.is_docs_only(["docs/templates/fleet/hub/agents-values-teams.yaml"])
        )
        self.assertFalse(
            ci_scope.is_docs_only(
                ["docs/prd/a.md", "docs/templates/datasets/projects/manifest.json"]
            )
        )
        # Any non-docs file fails safe -> full suite.
        self.assertFalse(
            ci_scope.is_docs_only(["docs/prd/a.md", "services/control-api/src/a.js"])
        )
        self.assertFalse(ci_scope.is_docs_only(["README.md"]))
        self.assertFalse(ci_scope.is_docs_only(["MAINTAINER.md"]))
        self.assertFalse(ci_scope.is_docs_only([".github/workflows/ci.yml"]))

    def test_cli_non_diff_events_always_run_full_suite(self) -> None:
        import ci_scope

        for event in ("schedule", "workflow_dispatch", "push"):
            with tempfile.NamedTemporaryFile("r+", encoding="utf-8") as out:
                rc = ci_scope.main(["--event", event, "--github-output", out.name])
                self.assertEqual(rc, 0)
                out.seek(0)
                self.assertIn("docs_only=false\n", out.read())

    def test_cli_missing_or_invalid_shas_fail_safe(self) -> None:
        import ci_scope

        for args in (
            ["--event", "pull_request", "--base", "", "--head", "abc"],
            ["--event", "merge_group", "--base", "0" * 40, "--head", "abc"],
            [
                "--event",
                "pull_request",
                "--base",
                "deadbeef" * 5,
                "--head",
                "cafebabe" * 5,
            ],
        ):
            with tempfile.NamedTemporaryFile("r+", encoding="utf-8") as out:
                rc = ci_scope.main([*args, "--github-output", out.name])
                self.assertEqual(rc, 0)
                out.seek(0)
                self.assertIn("docs_only=false\n", out.read())

    def test_cli_real_git_repo_detects_docs_only_vs_code(self) -> None:
        import ci_scope

        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            env = {
                **os.environ,
                "GIT_AUTHOR_NAME": "Test",
                "GIT_AUTHOR_EMAIL": "test@example.com",
                "GIT_COMMITTER_NAME": "Test",
                "GIT_COMMITTER_EMAIL": "test@example.com",
            }
            subprocess.run(["git", "init", "-q"], cwd=repo, check=True, env=env)
            (repo / "docs" / "adr").mkdir(parents=True)
            (repo / "docs" / "templates").mkdir(parents=True)
            (repo / "services").mkdir(parents=True)
            (repo / "docs" / "adr" / "a.md").write_text("v1\n", encoding="utf-8")
            subprocess.run(["git", "add", "."], cwd=repo, check=True, env=env)
            subprocess.run(
                ["git", "commit", "-q", "-m", "base"], cwd=repo, check=True, env=env
            )
            base = subprocess.check_output(
                ["git", "rev-parse", "HEAD"], cwd=repo, text=True
            ).strip()

            # Docs-only commit
            (repo / "docs" / "adr" / "a.md").write_text("v2\n", encoding="utf-8")
            subprocess.run(["git", "add", "."], cwd=repo, check=True, env=env)
            subprocess.run(
                ["git", "commit", "-q", "-m", "docs"], cwd=repo, check=True, env=env
            )
            docs_head = subprocess.check_output(
                ["git", "rev-parse", "HEAD"], cwd=repo, text=True
            ).strip()

            with tempfile.NamedTemporaryFile("r+", encoding="utf-8") as out:
                rc = ci_scope.main(
                    [
                        "--event",
                        "pull_request",
                        "--base",
                        base,
                        "--head",
                        docs_head,
                        "--repo",
                        str(repo),
                        "--github-output",
                        out.name,
                    ]
                )
                self.assertEqual(rc, 0)
                out.seek(0)
                self.assertIn("docs_only=true\n", out.read())

            # Touching docs/templates flips docs_only back to false
            (repo / "docs" / "templates" / "x.yaml").write_text(
                "k: v\n", encoding="utf-8"
            )
            subprocess.run(["git", "add", "."], cwd=repo, check=True, env=env)
            subprocess.run(
                ["git", "commit", "-q", "-m", "template"],
                cwd=repo,
                check=True,
                env=env,
            )
            tmpl_head = subprocess.check_output(
                ["git", "rev-parse", "HEAD"], cwd=repo, text=True
            ).strip()

            with tempfile.NamedTemporaryFile("r+", encoding="utf-8") as out:
                rc = ci_scope.main(
                    [
                        "--event",
                        "merge_group",
                        "--base",
                        base,
                        "--head",
                        tmpl_head,
                        "--repo",
                        str(repo),
                        "--github-output",
                        out.name,
                    ]
                )
                self.assertEqual(rc, 0)
                out.seek(0)
                self.assertIn("docs_only=false\n", out.read())

            # Advancing base branch with a service commit must not break docs_only for a docs PR.
            subprocess.run(
                ["git", "checkout", "-q", "-b", "main-advanced", base],
                cwd=repo,
                check=True,
                env=env,
            )
            (repo / "services" / "app.js").write_text(
                "console.log(1);\n", encoding="utf-8"
            )
            subprocess.run(["git", "add", "."], cwd=repo, check=True, env=env)
            subprocess.run(
                ["git", "commit", "-q", "-m", "service change on main"],
                cwd=repo,
                check=True,
                env=env,
            )
            advanced_base = subprocess.check_output(
                ["git", "rev-parse", "HEAD"], cwd=repo, text=True
            ).strip()

            with tempfile.NamedTemporaryFile("r+", encoding="utf-8") as out:
                rc = ci_scope.main(
                    [
                        "--event",
                        "pull_request",
                        "--base",
                        advanced_base,
                        "--head",
                        docs_head,
                        "--repo",
                        str(repo),
                        "--github-output",
                        out.name,
                    ]
                )
                self.assertEqual(rc, 0)
                out.seek(0)
                self.assertIn("docs_only=true\n", out.read())


class WorkflowCostContractTest(unittest.TestCase):
    def test_ci_consolidates_jobs_drops_redundant_main_push_and_caches_lint(
        self,
    ) -> None:
        ci = (WORKFLOWS / "ci.yml").read_text(encoding="utf-8")
        header = ci.split("\njobs:\n", 1)[0]
        self.assertNotIn("\n  push:\n", header)
        self.assertIn("\n  schedule:\n", header)
        self.assertIn("\n  workflow_dispatch:\n", header)
        self.assertIn("\n  merge_group:\n", header)

        jobs = _job_blocks(ci)
        # Keep job count consolidated to avoid per-job whole-minute rounding tax.
        self.assertLessEqual(len(jobs), 12)
        self.assertIn("changes", jobs)
        self.assertIn("runs-on: ubuntu-slim", jobs["changes"])
        self.assertIn("runs-on: ubuntu-slim", jobs["ci-required"])
        self.assertIn("runs-on: ubuntu-slim", jobs["dependency-review"])

        # Heavy jobs must gate on docs_only != 'true' and still skip drafts.
        for heavy in (
            "gateway-and-isolation",
            "control-api-and-firecrawl",
            "charts",
            "fleet-and-release",
            "db-fixtures",
            "kind-smoke",
        ):
            self.assertIn(heavy, jobs)
            self.assertIn("needs.changes.outputs.docs_only != 'true'", jobs[heavy])

        # Lint caches .tools and ~/.tflint.d/plugins keyed on ci/lint-versions.env.
        self.assertIn("actions/cache@", jobs["lint"])
        self.assertIn(".tools", jobs["lint"])
        self.assertIn("~/.tflint.d/plugins", jobs["lint"])
        self.assertIn("hashFiles('ci/lint-versions.env')", jobs["lint"])

    def test_build_images_skips_draft_pull_requests(self) -> None:
        wf = (WORKFLOWS / "build-images.yml").read_text(encoding="utf-8")
        header = wf.split("\njobs:\n", 1)[0]
        self.assertIn(
            "types: [opened, synchronize, reopened, ready_for_review]", header
        )
        jobs = _job_blocks(wf)
        self.assertIn(
            "github.event_name != 'pull_request' || !github.event.pull_request.draft",
            jobs["plan"],
        )

    def test_lightweight_workflows_use_ubuntu_slim_and_sf_evidence_skips_drafts(
        self,
    ) -> None:
        for name in (
            "dco.yml",
            "pr-labels.yml",
            "sf-evidence.yml",
            "factory-drift.yml",
        ):
            text = (WORKFLOWS / name).read_text(encoding="utf-8")
            self.assertIn("runs-on: ubuntu-slim", text, name)
            self.assertNotIn("runs-on: ubuntu-latest", text, name)

        sf = (WORKFLOWS / "sf-evidence.yml").read_text(encoding="utf-8")
        self.assertIn("!github.event.pull_request.draft", sf)


if __name__ == "__main__":
    unittest.main()
