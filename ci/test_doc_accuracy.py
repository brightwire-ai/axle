#!/usr/bin/env python3
"""Contributor and maintainer sentences match .github/workflows/ci.yml.

Also checks root Makefile test prerequisites and literal recipe paths.

Run: python3 -m unittest discover -s ci -p 'test_doc_accuracy.py'
"""

from __future__ import annotations

import glob
import re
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


_PATH = r"(?!-)([^\s;&|<>)'\"\\]+)"
_TARGET_RE = re.compile(r"^([A-Za-z0-9][A-Za-z0-9_.-]*):(?![:=])(.*)$")
_SUB_CD_RE = re.compile(
    r"(?<!\$)\(\s*cd\s+(?!-)((?:\$\([^)]*\)|[^\s;&|<>)'\"\\])+)\s*&&([^()]*)\)"
)
_CMD_RE = re.compile(rf"(?:^|[\s(;&|])(?:bash|cd|pytest\s+-q)\s+{_PATH}")
_NODE_TEST_RE = re.compile(
    r"(?:^|[\s(;&|])node\s+--test((?:\s+(?!#|\d+[<>])[^\s;&|<>()\\]+)+)"
)
_UNITTEST_RE = re.compile(
    rf"(?:^|[\s(;&|])unittest\s+discover\s+-s\s+{_PATH}(?:\s+-p\s+['\"]([^'\"]+)['\"])?"
)


def _extract_paths(text: str) -> list[str]:
    paths = [p for p in _CMD_RE.findall(text) if "$" not in p]
    for args in _NODE_TEST_RE.findall(text):
        for raw in args.split():
            p = raw.strip("'\"")
            if p and not p.startswith("-") and "$" not in p:
                paths.append(p)
    for d, pat in _UNITTEST_RE.findall(text):
        if "$" not in d:
            paths.append(f"{d}/{pat}" if pat and not set("$*?[") & set(pat) else d)
    return paths


def _path_exists(root: Path, path: str) -> bool:
    if glob.has_magic(path):
        return any(
            (root / match).is_file()
            for match in glob.iglob(path, root_dir=root, recursive=True)
        )
    return (root / path).exists()


def check_makefile_tests(
    text: str, root: Path
) -> tuple[list[str], list[str], list[str]]:
    targets: dict[str, list[str]] = {}
    recipes: dict[str, list[str]] = {}
    current: str | None = None
    for line in text.splitlines():
        if line.startswith("\t"):
            body = line.lstrip("\t @-+")
            if current and body and not body.startswith("#"):
                recipes.setdefault(current, []).append(body)
        elif match := _TARGET_RE.match(line):
            current, rhs = match.group(1), match.group(2).split("#", 1)[0]
            prereqs = [w for w in rhs.split() if "$" not in w and w != "|"]
            targets.setdefault(current, []).extend([] if "=" in rhs else prereqs)
        elif line.strip() and not line.lstrip().startswith("#"):
            current = None

    missing_prereqs = ["test"] if "test" not in targets else []
    missing_prereqs += [p for p in targets.get("test", []) if p not in targets]
    checked: list[str] = []
    for target in sorted(t for t in recipes if t.startswith("test-")):
        for line in recipes[target]:
            for base, sub in _SUB_CD_RE.findall(line):
                if "$" not in base:
                    checked.append(base)
                    checked += [f"{base.rstrip('/')}/{p}" for p in _extract_paths(sub)]
            checked.extend(_extract_paths(_SUB_CD_RE.sub(" ", line)))
    return missing_prereqs, checked, [p for p in checked if not _path_exists(root, p)]


class MakefileTestTargetsTest(unittest.TestCase):
    def test_root_makefile_test_targets_and_paths(self):
        prereqs, checked, missing = check_makefile_tests(read("Makefile"), ROOT)
        self.assertEqual(prereqs, [])
        self.assertGreaterEqual(len(checked), 5)
        self.assertEqual(missing, [])

    def test_makefile_checker_reports_missing_prereq_and_paths(self):
        fixture = (
            "test-bad:\n"
            "\t@bash tools/missing.sh\n"
            "\t@(cd ci && python3 -m pytest -q missing)\n"
            "\t@python3 -m unittest discover -s ci -p 'missing.py'\n"
            "\t@(cd charts/$$c && bash tests/run.sh)\n"
            "test: test-bad test-undefined\n"
        )
        prereqs, _, missing = check_makefile_tests(fixture, ROOT)
        self.assertEqual(prereqs, ["test-undefined"])
        self.assertEqual(missing, ["tools/missing.sh", "ci/missing", "ci/missing.py"])

    def test_makefile_checker_checks_node_test_paths_and_globs(self):
        fixture = (
            "test-node:\n"
            "\tnode --test tools/hub-admin-vm/guest/render-claude-settings.test.mjs\n"
            "\t@node --test ci/*.test.js tools/hub-admin-vm/guest/*.test.mjs\n"
            "\t@node --test 'tools/hub-admin-vm/**/*.test.mjs' ci/github-seat-policy.test.js\n"
            "\t@node --test charts/* # directory-only glob matches no files\n"
            "test: test-node\n"
        )
        prereqs, checked, missing = check_makefile_tests(fixture, ROOT)
        self.assertEqual(prereqs, [])
        self.assertIn("ci/*.test.js", checked)
        self.assertIn("ci/github-seat-policy.test.js", checked)
        self.assertEqual(
            missing,
            [
                "tools/hub-admin-vm/guest/render-claude-settings.test.mjs",
                "tools/hub-admin-vm/guest/*.test.mjs",
                "tools/hub-admin-vm/**/*.test.mjs",
                "charts/*",
            ],
        )
