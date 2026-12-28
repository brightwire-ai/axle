"""Repro and verification tests for F15 synthetic spoke-build eval tasks."""

from __future__ import annotations

import contextlib
import io
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from runner_eval.__main__ import main as cli_main  # noqa: E402
from runner_eval.card import card_markdown  # noqa: E402
from runner_eval.compare import run_paired_comparison  # noqa: E402
from runner_eval.score import prove_task, score_worktree  # noqa: E402
from runner_eval.tasks import (  # noqa: E402
    COMMAND_FIRST,
    DEFAULT_PER_RUN_BUDGET_CAP_USD,
    load_spoke_build_tasks,
    spoke_build_tasks_dir,
    validate_spoke_build_set,
    validate_task,
)

EXPECTED_SPOKE_BUILD_IDS = {
    "dashboard-v2-overview",
    "dashboard-column-repair",
    "site-landing-page",
}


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
    spoke_dir = Path(spoke_build_tasks_dir())
    fixture = task["fixture"]
    base_dir = spoke_dir / fixture["base_dir"]
    gold_dir = spoke_dir / fixture["gold_dir"]
    oracle_dir = spoke_dir / fixture["oracle_dir"]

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


class SpokeBuildTasksTests(unittest.TestCase):
    def test_spoke_build_tasks_load_validate_and_fit_per_run_cap(self) -> None:
        loaded = load_spoke_build_tasks()
        self.assertEqual({t["id"] for t in loaded}, EXPECTED_SPOKE_BUILD_IDS)
        self.assertEqual(validate_spoke_build_set(loaded), [])
        for task in loaded:
            self.assertEqual(validate_task(task), [])
            self.assertEqual(task["suite"], "spoke-build")
            self.assertTrue(task.get("synthetic"))
            self.assertIn(task.get("target"), {"dashboard", "site"})
        # Full 3-repeat paired run must fit under the SF decision 4 per-run cap (USD 25).
        paired_three_repeat_cap = sum(float(t["budget_usd"]) for t in loaded) * 3 * 2
        self.assertLessEqual(paired_three_repeat_cap, DEFAULT_PER_RUN_BUDGET_CAP_USD)

    def test_spoke_build_cards_render_cleanly_without_command_verify_prose(
        self,
    ) -> None:
        for task in load_spoke_build_tasks():
            rendered = card_markdown(task)
            for heading in ("## BRIEF", "## SCOPE", "## VERIFY", "## BUDGET"):
                self.assertIn(heading, rendered, task["id"])
            verify_section = rendered.split("## VERIFY", 1)[1].split("## BUDGET", 1)[0]
            for line in verify_section.splitlines():
                stripped = line.lstrip("- ").strip()
                if not stripped:
                    continue
                first = stripped.split(" ", 1)[0].lower()
                self.assertNotIn(first, COMMAND_FIRST, task["id"])

    def test_each_spoke_build_task_proves_base_fails_and_gold_passes(self) -> None:
        spoke_dir = Path(spoke_build_tasks_dir())
        for task in load_spoke_build_tasks():
            with self.subTest(task_id=task["id"]):
                fixture = task["fixture"]
                base_dir = spoke_dir / fixture["base_dir"]
                # Pre-existing baseline spec passes on base/.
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
                    f"base_spec failed for {task['id']}:\n{base_proc.stderr}",
                )

                with tempfile.TemporaryDirectory(prefix="spoke-eval-prove-") as tmp:
                    tmp_path = Path(tmp)
                    repo, resolved = _build_fixture_repo(task, tmp_path)
                    proof = prove_task(resolved, str(repo))
                    self.assertFalse(proof.get("skipped"), proof)
                    self.assertTrue(proof["base_failed"], proof)
                    self.assertTrue(proof["gold_passed"], proof)
                    self.assertTrue(proof["ok"], proof)

                    # Gold diff inside owns passes score_worktree.
                    work = tmp_path / "agent-wt"
                    _git(
                        repo, "worktree", "add", "--detach", str(work), resolved["base"]
                    )
                    try:
                        _copy_tree(spoke_dir / fixture["gold_dir"], work)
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

    def test_cli_list_card_check_and_paired_spoke_build_compare_with_budget_cap(
        self,
    ) -> None:
        # list --suite spoke-build lists the 3 synthetic tasks.
        list_buf = io.StringIO()
        with contextlib.redirect_stdout(list_buf):
            rc_list = cli_main(["list", "--suite", "spoke-build"])
        self.assertEqual(rc_list, 0)
        for tid in EXPECTED_SPOKE_BUILD_IDS:
            self.assertIn(tid, list_buf.getvalue())

        # card renders a spoke-build task by id.
        card_buf = io.StringIO()
        with contextlib.redirect_stdout(card_buf):
            rc_card = cli_main(["card", "dashboard-v2-overview"])
        self.assertEqual(rc_card, 0)
        self.assertIn("## BRIEF", card_buf.getvalue())

        # check validates default tasks, spoke-build suite, rubric, and N5 guard.
        check_buf = io.StringIO()
        with contextlib.redirect_stdout(check_buf):
            rc_check = cli_main(["check"])
        self.assertEqual(rc_check, 0)
        self.assertIn("spoke-build", check_buf.getvalue())

        # compare --suite spoke-build defaults to 3 repeats and SF decision 4 cap (USD 25).
        dry_buf = io.StringIO()
        with contextlib.redirect_stdout(dry_buf):
            rc_dry = cli_main(
                [
                    "compare",
                    "--baseline",
                    "claude",
                    "--candidate",
                    "codex",
                    "--suite",
                    "spoke-build",
                    "--report-only",
                ]
            )
        self.assertEqual(rc_dry, 0)
        plan = json.loads(dry_buf.getvalue())
        self.assertTrue(plan["dry_run"])
        self.assertEqual(set(plan["task_ids"]), EXPECTED_SPOKE_BUILD_IDS)
        self.assertEqual(plan["repeats"], 3)
        self.assertEqual(plan["caps"]["max_budget_usd"], DEFAULT_PER_RUN_BUDGET_CAP_USD)

        # Exceeding the per-run cap stops cleanly and records budget_cap.
        task_ids = sorted(EXPECTED_SPOKE_BUILD_IDS)
        with tempfile.TemporaryDirectory(prefix="spoke-eval-cap-") as tmp:
            expensive_runs = [
                {
                    "task_id": tid,
                    "repeat": rep,
                    "pass": True,
                    "cost_usd": 5.0,
                    "tokens": {"input": 1000, "output": 200, "total": 1200},
                    "requests": 2,
                }
                for tid in task_ids
                for rep in range(1, 4)
            ]
            base_path = Path(tmp) / "base.json"
            cand_path = Path(tmp) / "cand.json"
            base_path.write_text(json.dumps(expensive_runs), encoding="utf-8")
            cand_path.write_text(json.dumps(expensive_runs), encoding="utf-8")

            cap_buf = io.StringIO()
            with contextlib.redirect_stdout(cap_buf):
                rc_cap = cli_main(
                    [
                        "compare",
                        "--baseline",
                        str(base_path),
                        "--candidate",
                        str(cand_path),
                        "--suite",
                        "spoke-build",
                        "--repeats",
                        "3",
                        "--report-only",
                        "--seed",
                        "11",
                    ]
                )
            self.assertEqual(rc_cap, 0)
            pkt = json.loads(cap_buf.getvalue())
            self.assertEqual(pkt["stop_reason"], "budget_cap")
            self.assertEqual(pkt["cap_triggered"], "budget_usd")
            self.assertEqual(pkt["caps"]["max_budget_usd"], 25.0)
            self.assertEqual(pkt["completed_runs"], 5)

        # Normal paired 3-repeat run under USD 25 completes all 18 trials (3 tasks * 3 repeats * 2 arms).
        blind, _key = run_paired_comparison(
            task_ids,
            lambda tid, rep: {
                "pass": True,
                "cost_usd": 0.75,
                "tokens": {"input": 400, "output": 100},
                "requests": 2,
            },
            lambda tid, rep: {
                "pass": True,
                "cost_usd": 0.75,
                "tokens": {"input": 400, "output": 100},
                "requests": 2,
            },
            repeats=3,
            max_budget_usd=DEFAULT_PER_RUN_BUDGET_CAP_USD,
            seed=42,
            suite="spoke-build",
        )
        self.assertEqual(blind["stop_reason"], "completed")
        self.assertIsNone(blind["cap_triggered"])
        self.assertEqual(blind["completed_runs"], 18)
        self.assertEqual(blind["totals"]["cost_usd"], 13.5)


if __name__ == "__main__":
    unittest.main()
