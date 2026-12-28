"""Validation and oracle proof tests for the five S304 repro-first fixture tasks."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPRO_DIR = Path(__file__).resolve().parent
RUNNER_EVAL_ROOT = REPRO_DIR.parents[1]
if str(RUNNER_EVAL_ROOT) not in sys.path:
    sys.path.insert(0, str(RUNNER_EVAL_ROOT))

from runner_eval.card import card_markdown  # noqa: E402
from runner_eval.score import prove_task, score_worktree  # noqa: E402
from runner_eval.tasks import (  # noqa: E402
    COMMAND_FIRST,
    SECRET_RE,
    load_tasks,
    validate_set,
    validate_task,
)

EXPECTED_IDS = {
    "repro-01-verify-line-order",
    "repro-02-scope-glob-escape",
    "repro-03-budget-cap-boundary",
    "repro-04-audit-window-filter",
    "repro-05-planted-caller-break",
}

AXLE_ROOT = REPRO_DIR.parents[3]


def _load_layering_regex() -> re.Pattern[str]:
    ci_dir = str(AXLE_ROOT / "ci")
    if ci_dir not in sys.path:
        sys.path.insert(0, ci_dir)
    from lint_report import layering_pattern  # noqa: PLC0415

    ci_yml = (AXLE_ROOT / ".github" / "workflows" / "ci.yml").read_text(
        encoding="utf-8"
    )
    return re.compile(layering_pattern(ci_yml), re.IGNORECASE)


def _git(repo: Path, *args: str) -> str:
    return subprocess.check_output(
        ["git", "-C", str(repo), *args],
        text=True,
        stderr=subprocess.DEVNULL,
    ).strip()


def _copy_tree(src: Path, dst: Path) -> None:
    for item in src.rglob("*"):
        if "__pycache__" in item.parts or item.suffix == ".pyc":
            continue
        rel = item.relative_to(src)
        target = dst / rel
        if item.is_dir():
            target.mkdir(parents=True, exist_ok=True)
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(item, target)


def _build_fixture_repo(task: dict, parent: Path) -> tuple[Path, dict]:
    """Create a temp git repo with commit 1 = base/ and commit 2 = gold/ + oracle/."""
    fixture = task["fixture"]
    base_dir = REPRO_DIR / fixture["base_dir"]
    gold_dir = REPRO_DIR / fixture["gold_dir"]
    oracle_dir = REPRO_DIR / fixture["oracle_dir"]

    repo = parent / "repo"
    repo.mkdir(parents=True, exist_ok=True)
    _git(repo, "init", "-b", "main")
    _git(repo, "config", "user.email", "runner-eval@example.com")
    _git(repo, "config", "user.name", "runner-eval")

    _copy_tree(base_dir, repo)
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "base")
    base_sha = _git(repo, "rev-parse", "HEAD")

    _copy_tree(gold_dir, repo)
    _copy_tree(oracle_dir, repo)
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "gold")
    gold_sha = _git(repo, "rev-parse", "HEAD")

    resolved = dict(task)
    resolved["base"] = base_sha
    resolved["gold"] = gold_sha
    return repo, resolved


class ReproFirstTasksTests(unittest.TestCase):
    def test_five_tasks_load_and_validate_cleanly(self) -> None:
        tasks = load_tasks(str(REPRO_DIR))
        self.assertEqual(len(tasks), 5)
        self.assertEqual({t["id"] for t in tasks}, EXPECTED_IDS)
        self.assertEqual(validate_set(tasks), [])
        for task in tasks:
            self.assertEqual(validate_task(task), [])
            self.assertTrue(task.get("repro_first"))
            self.assertEqual(task.get("playbook"), "bug-fix")

    def test_cards_render_with_repro_first_and_valid_verify_prose(self) -> None:
        for task in load_tasks(str(REPRO_DIR)):
            rendered = card_markdown(task)
            for heading in ("## BRIEF", "## SCOPE", "## VERIFY", "## BUDGET"):
                self.assertIn(heading, rendered, task["id"])
            self.assertIn("Playbook: bug-fix", rendered, task["id"])
            self.assertIn("First commit:", rendered, task["id"])
            verify_section = rendered.split("## VERIFY", 1)[1].split("## BUDGET", 1)[0]
            for line in verify_section.splitlines():
                stripped = line.lstrip("- ").strip()
                if not stripped:
                    continue
                first = stripped.split(" ", 1)[0].lower()
                self.assertNotIn(first, COMMAND_FIRST, task["id"])

    def test_public_safe_zero_tenants_and_zero_secrets(self) -> None:
        layering_re = _load_layering_regex()
        for path in sorted(REPRO_DIR.rglob("*")):
            if not path.is_file() or "__pycache__" in path.parts:
                continue
            text = path.read_text(encoding="utf-8")
            self.assertIsNone(
                SECRET_RE.search(text), f"secret/channel pattern in {path}"
            )
            self.assertIsNone(layering_re.search(text), f"tenant identifier in {path}")

    def test_every_task_base_passes_baseline_and_fails_oracle_while_gold_passes(
        self,
    ) -> None:
        for task in load_tasks(str(REPRO_DIR)):
            with self.subTest(task_id=task["id"]):
                fixture = task["fixture"]
                base_dir = REPRO_DIR / fixture["base_dir"]
                # 1. Pre-existing baseline spec passes on base/.
                base_proc = subprocess.run(
                    [
                        sys.executable,
                        "-m",
                        "unittest",
                        "discover",
                        "-s",
                        "test",
                        "-p",
                        "base_spec.py",
                    ],
                    cwd=str(base_dir),
                    text=True,
                    capture_output=True,
                    timeout=30,
                    check=False,
                )
                self.assertEqual(
                    base_proc.returncode,
                    0,
                    f"baseline failed on base for {task['id']}:\n{base_proc.stderr}",
                )

                # 2. runner_eval.score.prove_task proves base_failed=True & gold_passed=True.
                with tempfile.TemporaryDirectory(prefix="s304-prove-") as tmp:
                    tmp_path = Path(tmp)
                    repo, resolved = _build_fixture_repo(task, tmp_path)
                    proof = prove_task(resolved, str(repo))
                    self.assertFalse(proof.get("skipped"), proof)
                    self.assertTrue(proof["base_failed"], proof)
                    self.assertTrue(proof["gold_passed"], proof)
                    self.assertTrue(proof["ok"], proof)

                    # 3. score_worktree confirms gold diff inside owns passes.
                    work = tmp_path / "agent-worktree"
                    _git(
                        repo, "worktree", "add", "--detach", str(work), resolved["base"]
                    )
                    try:
                        _copy_tree(REPRO_DIR / fixture["gold_dir"], work)
                        result = score_worktree(resolved, str(work), str(repo))
                        self.assertTrue(result["pass"], result)
                    finally:
                        subprocess.run(
                            [
                                "git",
                                "-C",
                                str(repo),
                                "worktree",
                                "remove",
                                "--force",
                                str(work),
                            ],
                            check=False,
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                        )

    def test_planted_caller_break_passes_unit_only_and_fails_caller_oracle(
        self,
    ) -> None:
        tasks = {t["id"]: t for t in load_tasks(str(REPRO_DIR))}
        task = tasks["repro-05-planted-caller-break"]
        self.assertIn("planted-caller-break", task.get("tags", []))
        self.assertIn("src/report_aggregator.py", task.get("caller_paths", []))
        fixture = task["fixture"]

        with tempfile.TemporaryDirectory(prefix="s304-caller-break-") as tmp:
            work = Path(tmp) / "work"
            work.mkdir()
            _copy_tree(REPRO_DIR / fixture["base_dir"], work)
            _copy_tree(REPRO_DIR / fixture["planted_caller_break_dir"], work)

            # Narrow unit check passes on the planted caller break.
            unit_proc = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "unittest",
                    "discover",
                    "-s",
                    "test",
                    "-p",
                    "unit_only_spec.py",
                ],
                cwd=str(work),
                env={**os.environ, "PYTHONPATH": str(work)},
                text=True,
                capture_output=True,
                timeout=30,
                check=False,
            )
            self.assertEqual(
                unit_proc.returncode,
                0,
                f"unit_only_spec should pass on planted_caller_break:\n{unit_proc.stderr}",
            )

            # External caller oracle catches the blast-radius KeyError('retryable').
            _copy_tree(REPRO_DIR / fixture["oracle_dir"], work)
            caller_proc = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "unittest",
                    "discover",
                    "-s",
                    "test",
                    "-p",
                    "caller_oracle_spec.py",
                ],
                cwd=str(work),
                env={**os.environ, "PYTHONPATH": str(work)},
                text=True,
                capture_output=True,
                timeout=30,
                check=False,
            )
            self.assertNotEqual(
                caller_proc.returncode,
                0,
                "caller_oracle_spec must fail on planted_caller_break",
            )
            self.assertIn("KeyError: 'retryable'", caller_proc.stderr)


if __name__ == "__main__":
    unittest.main()
