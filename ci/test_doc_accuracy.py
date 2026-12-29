#!/usr/bin/env python3
"""Contributor and maintainer sentences match .github/workflows/ci.yml.

Run: python3 -m unittest discover -s ci -p 'test_doc_accuracy.py'
"""

from __future__ import annotations

import os
import re
import shlex
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

_MAKE_ASSIGN_RE = re.compile(r"^[A-Za-z0-9_.-]+\s*(?:\?=|::=|:=|\+=|!=|=)")
_MAKE_TARGET_RE = re.compile(r"^([^:=\t#]+?)\s*::?(?!=)\s*(.*)$")
_MAKE_VAR_RE = re.compile(r"\$[({][^)}]*[)}]")
_ENV_ASSIGN_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
_SHELL_KEYWORDS = frozenset({"if", "then", "elif", "else", "fi", "do", "done", "!"})
_SHELL_SEPARATORS = frozenset({";", "&&", "||", "|", "&"})
_REDIRECT_OPS = frozenset({">", ">>", "<", "<>", ">&", "<&", ">|"})
_GLOB_CHARS = set("*?[]{}")


def parse_makefile(text: str) -> tuple[dict[str, list[str]], dict[str, list[str]]]:
    """Parse Makefile rules into (targets -> prerequisites, targets -> recipe lines)."""
    targets: dict[str, list[str]] = {}
    recipes: dict[str, list[str]] = {}
    current_targets: list[str] = []
    lines = text.splitlines()
    i = 0
    while i < len(lines):
        raw = lines[i]
        if raw.startswith("\t") and current_targets:
            buf = [raw[1:]]
            while buf[-1].endswith("\\") and i + 1 < len(lines):
                buf[-1] = buf[-1][:-1]
                i += 1
                nxt = lines[i]
                buf.append(nxt[1:] if nxt.startswith("\t") else nxt)
            logical = " ".join(buf)
            for t in current_targets:
                recipes.setdefault(t, []).append(logical)
            i += 1
            continue

        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            i += 1
            continue

        joined = raw
        while joined.endswith("\\") and i + 1 < len(lines):
            joined = joined[:-1] + " " + lines[i + 1].lstrip()
            i += 1
        i += 1

        if _MAKE_ASSIGN_RE.match(joined.lstrip()):
            current_targets = []
            continue

        match = _MAKE_TARGET_RE.match(joined)
        if not match:
            current_targets = []
            continue

        lhs_raw, rhs_raw = match.group(1), match.group(2)
        rhs_clean = rhs_raw.split("#", 1)[0]
        prereq_part, _, inline_recipe = rhs_clean.partition(";")
        prereqs = [tok for tok in prereq_part.split() if tok != "|"]
        rule_targets = [
            tok
            for tok in lhs_raw.split()
            if not tok.startswith(".") and "$" not in tok and "%" not in tok
        ]
        current_targets = rule_targets
        for t in rule_targets:
            targets.setdefault(t, []).extend(prereqs)
            recipes.setdefault(t, [])
            if inline_recipe.strip():
                recipes[t].append(inline_recipe.strip())

    return targets, recipes


def _is_literal_rel_path(token: str) -> bool:
    if not token or token.startswith(("/", "-")) or "://" in token:
        return False
    if "$" in token or any(ch in token for ch in _GLOB_CHARS):
        return False
    return True


def _split_shell_tokens(line: str) -> list[str]:
    cleaned = line.lstrip().lstrip("@-+")
    cleaned = _MAKE_VAR_RE.sub("$MAKEVAR", cleaned)
    lex = shlex.shlex(cleaned, posix=True, punctuation_chars=True)
    lex.whitespace_split = True
    raw_tokens = list(lex)
    out: list[str] = []
    for tok in raw_tokens:
        if len(tok) > 1 and set(tok) <= set("();<>|&") and ("(" in tok or ")" in tok):
            buf = ""
            for ch in tok:
                if ch in ("(", ")"):
                    if buf:
                        out.append(buf)
                        buf = ""
                    out.append(ch)
                else:
                    buf += ch
            if buf:
                out.append(buf)
        else:
            out.append(tok)
    return out


def _normalize_rel(cwd: Path, rel: str) -> str:
    return Path(os.path.normpath((cwd / rel).as_posix())).as_posix()


def _extract_cmd_paths(
    cmd: list[str], cwd_stack: list[Path | None], found: list[str]
) -> None:
    if not cmd:
        return
    args: list[str] = []
    idx = 0
    while idx < len(cmd):
        tok = cmd[idx]
        if tok in _REDIRECT_OPS:
            idx += 2
            continue
        if len(tok) >= 2 and tok[0].isdigit() and tok[1:] in _REDIRECT_OPS:
            idx += 2
            continue
        args.append(tok)
        idx += 1

    while args and _ENV_ASSIGN_RE.match(args[0]):
        args.pop(0)
    if not args:
        return

    exe = args[0]
    if exe in ("echo", "printf"):
        return
    if exe == "cd":
        if (
            len(args) >= 2
            and _is_literal_rel_path(args[1])
            and cwd_stack[-1] is not None
        ):
            norm = _normalize_rel(cwd_stack[-1], args[1])
            found.append(norm)
            cwd_stack[-1] = Path(norm)
        else:
            cwd_stack[-1] = None
        return

    if cwd_stack[-1] is None:
        return

    if "unittest" in args and "discover" in args:
        start_dir: str | None = None
        pattern: str | None = None
        j = 0
        while j < len(args):
            a = args[j]
            if a in ("-s", "--start-directory") and j + 1 < len(args):
                start_dir = args[j + 1]
                j += 2
                continue
            if a.startswith("--start-directory="):
                start_dir = a.split("=", 1)[1]
            elif a in ("-p", "--pattern") and j + 1 < len(args):
                pattern = args[j + 1]
                j += 2
                continue
            elif a.startswith("--pattern="):
                pattern = a.split("=", 1)[1]
            j += 1
        if start_dir is None and pattern:
            start_dir = "."
        if start_dir and _is_literal_rel_path(start_dir):
            start_norm = _normalize_rel(cwd_stack[-1], start_dir)
            found.append(start_norm)
            if pattern and _is_literal_rel_path(pattern):
                found.append(_normalize_rel(Path(start_norm), pattern))
        return

    for pos, tok in enumerate(args):
        if pos == 0 and "/" not in tok:
            continue
        if _ENV_ASSIGN_RE.match(tok):
            continue
        if "/" in tok and _is_literal_rel_path(tok):
            found.append(_normalize_rel(cwd_stack[-1], tok))


def extract_recipe_paths(recipe_lines: list[str]) -> list[str]:
    """Extract literal repository-relative paths referenced by Makefile recipe lines."""
    found: list[str] = []
    for line in recipe_lines:
        tokens = _split_shell_tokens(line)
        cwd_stack: list[Path | None] = [Path(".")]
        cmd: list[str] = []

        for tok in tokens:
            if tok == "(":
                _extract_cmd_paths(cmd, cwd_stack, found)
                cmd = []
                cwd_stack.append(cwd_stack[-1])
            elif tok == ")":
                _extract_cmd_paths(cmd, cwd_stack, found)
                cmd = []
                if len(cwd_stack) > 1:
                    cwd_stack.pop()
            elif tok in _SHELL_SEPARATORS or (not cmd and tok in _SHELL_KEYWORDS):
                _extract_cmd_paths(cmd, cwd_stack, found)
                cmd = []
            else:
                cmd.append(tok)
        _extract_cmd_paths(cmd, cwd_stack, found)

    return found


def check_makefile_test_targets(
    makefile_text: str, root: Path
) -> tuple[list[str], list[tuple[str, str]]]:
    """Return (missing_test_prereqs, missing_recipe_paths) for Makefile test targets."""
    targets, recipes = parse_makefile(makefile_text)
    if "test" not in targets:
        return ["test (target not defined)"], []

    missing_prereqs = [p for p in targets["test"] if p not in targets]

    test_targets = {t for t in targets if t == "test" or t.startswith("test-")}
    queue = list(targets["test"])
    while queue:
        dep = queue.pop()
        if dep in targets and dep not in test_targets:
            test_targets.add(dep)
            queue.extend(targets[dep])

    missing_paths: list[tuple[str, str]] = []
    for target in sorted(test_targets):
        for rel in extract_recipe_paths(recipes.get(target, [])):
            if not (root / rel).exists():
                missing_paths.append((target, rel))

    return missing_prereqs, missing_paths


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


class RootMakefileTestTargetsTest(unittest.TestCase):
    """Root Makefile test targets only name existing paths and defined prerequisites."""

    def test_root_makefile_test_prereqs_are_defined(self):
        text = read("Makefile")
        targets, _ = parse_makefile(text)
        self.assertIn("test", targets)
        self.assertTrue(targets["test"], "test target must list prerequisites")
        missing_prereqs, _ = check_makefile_test_targets(text, ROOT)
        self.assertEqual(missing_prereqs, [])

    def test_root_makefile_test_recipe_paths_exist(self):
        text = read("Makefile")
        targets, recipes = parse_makefile(text)
        checked = [
            rel
            for t in targets
            if t == "test" or t.startswith("test-")
            for rel in extract_recipe_paths(recipes.get(t, []))
        ]
        self.assertTrue(checked, "expected literal repository paths in test recipes")
        _, missing_paths = check_makefile_test_targets(text, ROOT)
        self.assertEqual(missing_paths, [])

    def test_checker_rejects_missing_prereqs_and_missing_paths(self):
        broken = (
            ".PHONY: test test-missing-prereq test-broken\n"
            "test-broken:\n"
            "\tnode --test tools/nonexistent-suite/sample.test.mjs\n"
            '\t@if [ "$$(uname -s)" = "Linux" ]; then \\\n'
            "\t\tbash tools/nonexistent-suite/run.sh; \\\n"
            "\telse \\\n"
            '\t\techo "Skipping tools/nonexistent-suite/run.sh on $$(uname -s) (Linux/GNU)."; \\\n'
            "\tfi\n"
            "test: test-broken test-missing-prereq\n"
        )
        missing_prereqs, missing_paths = check_makefile_test_targets(broken, ROOT)
        self.assertEqual(missing_prereqs, ["test-missing-prereq"])
        self.assertEqual(
            missing_paths,
            [
                ("test-broken", "tools/nonexistent-suite/sample.test.mjs"),
                ("test-broken", "tools/nonexistent-suite/run.sh"),
            ],
        )
