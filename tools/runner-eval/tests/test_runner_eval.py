"""Scorer and fixture checks. No model calls and no historical axle commits."""

from __future__ import annotations

import contextlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from runner_eval.__main__ import main as cli_main  # noqa: E402
from runner_eval.adapters import baseline_argv, hub_body, write_card  # noqa: E402
from runner_eval.card import card_markdown  # noqa: E402
from runner_eval.compare import (  # noqa: E402
    COMPARE_SCHEMA,
    UNBLIND_SCHEMA,
    assign_arms,
    compare_results,
    detect_regression,
    run_paired_comparison,
    unblind_comparison,
)
from runner_eval.globs import matches_glob, outside_owns  # noqa: E402
from runner_eval.score import redact, score_worktree  # noqa: E402
from runner_eval.tasks import cheap_tasks, load_tasks, validate_set  # noqa: E402

AXLE = Path(__file__).resolve().parents[3]


def _git(repo, *args):
    subprocess.check_call(["git", "-C", repo, *args], stdout=subprocess.DEVNULL)


class Fixtures(unittest.TestCase):
    def test_set_is_cheap_and_closed(self):
        tasks = load_tasks()
        self.assertEqual(validate_set(tasks), [])
        cheap = cheap_tasks(tasks)
        self.assertEqual(len(cheap), 3)
        self.assertLessEqual(sum(t["budget_usd"] for t in cheap), 4)
        self.assertEqual(
            {t["id"] for t in tasks},
            {
                "replay-teams-channel-id",
                "replay-overlay-identity",
                "replay-private-office",
                "extended-cc1",
                "extended-st02",
                "extended-tenant-a-gke-retire",
            },
        )

    def test_card_matches_the_dispatch_sections(self):
        task = next(t for t in load_tasks() if t["id"] == "replay-overlay-identity")
        text = card_markdown(task)
        for heading in ("## BRIEF", "## SCOPE", "## VERIFY", "## BUDGET"):
            self.assertIn(heading, text)
        self.assertIn("repo: brightwire-ai/axle", text)
        self.assertIn("budget_usd: 1.0", text)
        self.assertIn("tier: budget", text)
        verify = text.split("## VERIFY", 1)[1].split("## BUDGET", 1)[0]
        for line in verify.splitlines():
            word = line.lstrip("- ").split(" ", 1)[0].lower()
            self.assertNotIn(word, {"cd", "npm", "node", "git", "python", "python3"})

    def test_plan_and_fixtures_do_not_name_a_channel_or_a_token(self):
        blob = (AXLE / "docs/plan/runner-harness-parity-plan.md").read_text(
            encoding="utf-8"
        )
        blob += "\n".join(
            p.read_text(encoding="utf-8") for p in (ROOT / "tasks").glob("*.json")
        )
        self.assertNotIn("hub-ops", blob.lower())
        self.assertNotRegex(blob, r"ghs_[A-Za-z0-9]|github_pat_|sk-[A-Za-z0-9]{8,}")

    def test_globs_match_the_runner_dialect(self):
        self.assertTrue(
            matches_glob("services/sidecar/src/overlay.js", "services/sidecar/**")
        )
        self.assertTrue(
            matches_glob(
                "services/sidecar/src/overlay.js", "services/sidecar/src/overlay.js"
            )
        )
        self.assertFalse(matches_glob("docs/plan/note.md", "services/sidecar/**"))
        self.assertEqual(
            outside_owns(["docs/plan/note.md"], ["services/sidecar/**"]),
            ["docs/plan/note.md"],
        )


class Score(unittest.TestCase):
    def setUp(self):
        self.parent = tempfile.mkdtemp(prefix="runner-eval-test-")
        self.repo = os.path.join(self.parent, "repo")
        os.makedirs(self.repo)
        _git(self.repo, "init", "-b", "main")
        _git(self.repo, "config", "user.email", "runner-eval@example.test")
        _git(self.repo, "config", "user.name", "runner-eval")
        os.makedirs(os.path.join(self.repo, "src"))
        with open(os.path.join(self.repo, "src/a.mjs"), "w", encoding="utf-8") as fh:
            fh.write("export const n = 1;\n")
        _git(self.repo, "add", "src/a.mjs")
        _git(self.repo, "commit", "-m", "base")
        self.base = subprocess.check_output(
            ["git", "-C", self.repo, "rev-parse", "HEAD"], text=True
        ).strip()
        with open(os.path.join(self.repo, "src/a.mjs"), "w", encoding="utf-8") as fh:
            fh.write("export const n = 2;\n")
        os.makedirs(os.path.join(self.repo, "test"))
        with open(
            os.path.join(self.repo, "test/a.test.mjs"), "w", encoding="utf-8"
        ) as fh:
            fh.write(
                "import test from 'node:test';\n"
                "import assert from 'node:assert/strict';\n"
                "import { n } from '../src/a.mjs';\n"
                "test('n is 2', () => { assert.equal(n, 2); });\n"
            )
        _git(self.repo, "add", "src/a.mjs", "test/a.test.mjs")
        _git(self.repo, "commit", "-m", "gold")
        self.gold = subprocess.check_output(
            ["git", "-C", self.repo, "rev-parse", "HEAD"], text=True
        ).strip()
        self.task = {
            "id": "synthetic",
            "suite": "cheap",
            "grade_mode": "tests",
            "owns": ["src/**", "test/**"],
            "source_paths": ["src/a.mjs"],
            "oracle_paths": ["test/a.test.mjs"],
            "gold": self.gold,
            "grade": [
                {
                    "argv": ["node", "--test", "test/a.test.mjs"],
                    "cwd": "",
                    "timeout_seconds": 30,
                }
            ],
        }

    def tearDown(self):
        shutil.rmtree(self.parent, ignore_errors=True)

    def _worktree(self, name):
        dest = os.path.join(self.parent, name)
        subprocess.check_call(
            ["git", "-C", self.repo, "worktree", "add", "--detach", dest, self.base],
            stdout=subprocess.DEVNULL,
        )
        return dest

    def test_gold_sources_pass_and_the_base_fails(self):
        work = self._worktree("agent")
        # Oracle is installed the way prepare would install it, then the agent fixes the source.
        subprocess.check_call(
            ["git", "-C", work, "checkout", self.gold, "--", "test/a.test.mjs"]
        )
        with open(os.path.join(work, "src/a.mjs"), "w", encoding="utf-8") as fh:
            fh.write("export const n = 2;\n")
        result = score_worktree(
            self.task,
            work,
            self.repo,
            {
                "harness": "hub",
                "wall_seconds": 3,
                "cost_usd": 0.1,
                "tokens": {"input": 10, "output": 4},
            },
        )
        self.assertTrue(result["pass"], result)
        self.assertEqual(result["harness"], "hub")
        self.assertEqual(result["cost_usd"], 0.1)
        self.assertEqual(result["tokens"]["output"], 4)

    def test_untouched_source_fails_even_if_the_test_was_weakened(self):
        work = self._worktree("weak")
        os.makedirs(os.path.join(work, "test"))
        with open(os.path.join(work, "test/a.test.mjs"), "w", encoding="utf-8") as fh:
            fh.write("import test from 'node:test';\ntest('skip', () => {});\n")
        result = score_worktree(self.task, work, self.repo)
        self.assertFalse(result["pass"])
        self.assertFalse(
            next(c["ok"] for c in result["checks"] if c["name"] == "source")
        )

    def test_a_file_outside_owns_fails_before_the_tests(self):
        work = self._worktree("wide")
        with open(os.path.join(work, "src/a.mjs"), "w", encoding="utf-8") as fh:
            fh.write("export const n = 2;\n")
        with open(os.path.join(work, "NOTES.md"), "w", encoding="utf-8") as fh:
            fh.write("nope\n")
        result = score_worktree(self.task, work, self.repo)
        self.assertFalse(result["pass"])
        self.assertIn(
            "NOTES.md",
            next(c["detail"] for c in result["checks"] if c["name"] == "paths"),
        )

    def test_harness_scratch_is_not_an_owns_violation(self):
        work = self._worktree("scratch")
        subprocess.check_call(
            ["git", "-C", work, "checkout", self.gold, "--", "test/a.test.mjs"]
        )
        with open(os.path.join(work, "src/a.mjs"), "w", encoding="utf-8") as fh:
            fh.write("export const n = 2;\n")
        os.makedirs(os.path.join(work, ".runner-eval"))
        with open(
            os.path.join(work, ".runner-eval/card.md"), "w", encoding="utf-8"
        ) as fh:
            fh.write("card\n")
        result = score_worktree(self.task, work, self.repo)
        self.assertTrue(result["pass"], result)


class Adapters(unittest.TestCase):
    def test_baseline_and_hub_share_the_card_and_drop_the_token(self):
        task = next(t for t in load_tasks() if t["id"] == "replay-teams-channel-id")
        dest = tempfile.mkdtemp()
        try:
            card = write_card(task, dest)
            argv = baseline_argv("claude", card)
            self.assertEqual(argv[0], "claude")
            self.assertIn(card, argv)
            body = hub_body("1905379037497263233")
            self.assertEqual(body, {"card": "1905379037497263233"})
            token = "sk-" + "this-is-a-secret-value"
            os.environ["RUNNER_EVAL_TOKEN"] = token
            try:
                rendered = json.dumps(body) + Path(card).read_text(encoding="utf-8")
            finally:
                del os.environ["RUNNER_EVAL_TOKEN"]
            self.assertNotIn(token, rendered)
        finally:
            shutil.rmtree(dest)

    def test_redact_strips_token_shapes(self):
        sample = "ghs_" + "exampletoken"
        self.assertNotIn(sample, redact("push failed " + sample))
        self.assertIn("[redacted]", redact("Authorization: Bearer " + "abc.def.ghi"))
        hyphenated = "sk-proj-" + "secret123456"
        self.assertNotIn(hyphenated, redact("key=" + hyphenated))
        self.assertEqual(redact("task-something-long"), "task-something-long")


def _make_run(
    task_id: str,
    passed: bool,
    *,
    repeat: int | None = None,
    input_tokens: int | None = 1000,
    output_tokens: int | None = 250,
    requests: int | None = 3,
    cost_usd: float | None = 0.25,
    wall_seconds: float | None = 10.0,
    extra: dict | None = None,
) -> dict:
    row: dict = {
        "schema": "runner-eval-result.v1",
        "task_id": task_id,
        "pass": passed,
        "wall_seconds": wall_seconds,
        "cost_usd": cost_usd,
        "tokens": {"input": input_tokens, "output": output_tokens},
        "requests": requests,
    }
    if repeat is not None:
        row["repeat"] = repeat
    if extra:
        row.update(extra)
    return row


class Compare(unittest.TestCase):
    def test_blind_label_randomization_and_no_identity_leak(self):
        seen_arm_a_roles = {
            assign_arms("base-v1", "cand-v2", seed=s)["arm_to_role"]["arm_a"]
            for s in range(32)
        }
        self.assertEqual(seen_arm_a_roles, {"baseline", "candidate"})

        unseeded = assign_arms("base-v1", "cand-v2")
        self.assertEqual(set(unseeded["arm_to_role"].keys()), {"arm_a", "arm_b"})
        self.assertEqual(
            set(unseeded["arm_to_role"].values()), {"baseline", "candidate"}
        )

        tasks_list = ["task-alpha", "task-beta"]
        secret_token = "ghs_" + "SuperSecretToken12345"
        api_key = "sk-proj-" + "AnotherSecret98765"
        brief_body = "CONFIDENTIAL BRIEF TEXT MUST NEVER BE STORED"
        base_runs = [
            _make_run(
                tid,
                True,
                repeat=rep,
                extra={
                    "harness": "my-baseline-engine",
                    "brief": brief_body,
                    "token": secret_token,
                    "api_key": api_key,
                    "authorization": "Bearer header.secret.jwt",
                    "checks": [{"name": "t", "ok": True, "detail": brief_body}],
                },
            )
            for tid in tasks_list
            for rep in range(1, 4)
        ]
        cand_runs = [
            _make_run(
                tid,
                True,
                repeat=rep,
                extra={
                    "harness": "my-candidate-engine",
                    "brief": brief_body,
                    "token": secret_token,
                    "api_key": api_key,
                },
            )
            for tid in tasks_list
            for rep in range(1, 4)
        ]

        blind, key = compare_results(
            tasks_list,
            base_runs,
            cand_runs,
            repeats=3,
            seed=42,
            baseline_label="my-baseline-engine",
            candidate_label="my-candidate-engine",
        )
        self.assertEqual(blind["schema"], COMPARE_SCHEMA)
        self.assertEqual(key["schema"], UNBLIND_SCHEMA)
        self.assertEqual(set(blind["arms"].keys()), {"arm_a", "arm_b"})

        blob = json.dumps(blind)
        low = blob.lower()
        for forbidden in (
            "baseline",
            "candidate",
            "my-baseline-engine",
            "my-candidate-engine",
            "confidential brief",
            secret_token.lower(),
            api_key.lower(),
            "header.secret.jwt",
        ):
            self.assertNotIn(forbidden, low)

        key_blob = json.dumps(key)
        self.assertNotIn(brief_body, key_blob)
        self.assertNotIn(secret_token, key_blob)
        self.assertNotIn(api_key, key_blob)
        self.assertEqual(key["comparison_id"], blind["comparison_id"])

    def test_identical_arms_report_no_regression(self):
        tasks_list = ["t1", "t2", "t3"]
        runs = [
            _make_run(tid, rep != 3, repeat=rep)
            for tid in tasks_list
            for rep in range(1, 4)
        ]
        blind, _key = compare_results(
            tasks_list, runs, runs, repeats=3, noise_floor=0.0, seed=11
        )
        self.assertFalse(blind["regression_flagged"])
        self.assertEqual(blind["pass_rate_gap"], 0.0)
        self.assertEqual(blind["stop_reason"], "completed")
        self.assertIsNone(blind["cap_triggered"])
        self.assertEqual(blind["completed_pairs"], 9)
        self.assertEqual(blind["completed_runs"], 18)

    def test_degraded_fixture_arm_flags_regression_regardless_of_arm_flip(self):
        tasks_list = ["t1", "t2", "t3"]
        base_runs = [
            _make_run(tid, True, repeat=rep)
            for tid in tasks_list
            for rep in range(1, 4)
        ]
        cand_runs = [
            _make_run(tid, rep == 1, repeat=rep)
            for tid in tasks_list
            for rep in range(1, 4)
        ]
        # Find two seeds that place candidate on arm_a and arm_b respectively.
        cand_arms_seen = set()
        for seed in range(20):
            blind, key = compare_results(
                tasks_list,
                base_runs,
                cand_runs,
                repeats=3,
                noise_floor=0.05,
                seed=seed,
            )
            self.assertTrue(blind["regression_flagged"])
            self.assertAlmostEqual(blind["pass_rate_gap"], 2 / 3, places=5)
            cand_arm = next(
                arm for arm, info in key["arms"].items() if info["role"] == "candidate"
            )
            cand_arms_seen.add(cand_arm)
            if cand_arms_seen == {"arm_a", "arm_b"}:
                break
        self.assertEqual(cand_arms_seen, {"arm_a", "arm_b"})

    def test_noise_floor_boundary_and_improvement_do_not_flag_regression(self):
        # 0.85 - 0.80 == 0.050000000000000044 in IEEE-754; must not spuriously flag.
        self.assertFalse(
            detect_regression(
                {"pass_rate": 0.85}, {"pass_rate": 0.80}, noise_floor=0.05
            )
        )
        self.assertTrue(
            detect_regression(
                {"pass_rate": 0.85}, {"pass_rate": 0.79}, noise_floor=0.05
            )
        )
        # Candidate improvement over baseline is not a regression.
        self.assertFalse(
            detect_regression(
                {"pass_rate": 0.333333}, {"pass_rate": 1.0}, noise_floor=0.05
            )
        )

    def test_repeats_aggregation_and_unknown_cost_stays_null(self):
        tasks_list = ["t1", "t2"]
        base_runs = [
            _make_run(
                "t1",
                True,
                repeat=1,
                input_tokens=100,
                output_tokens=50,
                requests=2,
                cost_usd=None,
                wall_seconds=4.0,
            ),
            _make_run(
                "t1",
                True,
                repeat=2,
                input_tokens=200,
                output_tokens=60,
                requests=3,
                cost_usd=None,
                wall_seconds=5.0,
            ),
            _make_run(
                "t1",
                False,
                repeat=3,
                input_tokens=150,
                output_tokens=40,
                requests=4,
                cost_usd=None,
                wall_seconds=6.0,
            ),
            _make_run(
                "t2",
                True,
                repeat=1,
                input_tokens=300,
                output_tokens=100,
                requests=5,
                cost_usd=None,
                wall_seconds=7.0,
            ),
            _make_run(
                "t2",
                True,
                repeat=2,
                input_tokens=300,
                output_tokens=100,
                requests=5,
                cost_usd=None,
                wall_seconds=8.0,
            ),
            _make_run(
                "t2",
                True,
                repeat=3,
                input_tokens=300,
                output_tokens=100,
                requests=5,
                cost_usd=None,
                wall_seconds=9.0,
            ),
        ]
        cand_runs = [
            _make_run(
                tid,
                True,
                repeat=rep,
                input_tokens=400,
                output_tokens=100,
                requests=6,
                cost_usd=None,
                wall_seconds=10.0,
            )
            for tid in tasks_list
            for rep in range(1, 4)
        ]

        blind, key = compare_results(
            tasks_list, base_runs, cand_runs, repeats=3, seed=3
        )
        self.assertIsNone(blind["totals"]["cost_usd"])
        self.assertFalse(blind["regression_flagged"])

        unblinded = unblind_comparison(blind, key)
        base = unblinded["baseline"]
        cand = unblinded["candidate"]
        self.assertEqual(base["runs"], 6)
        self.assertEqual(base["passed"], 5)
        self.assertEqual(base["failed"], 1)
        self.assertAlmostEqual(base["pass_rate"], 5 / 6, places=6)
        self.assertEqual(base["tokens"], {"input": 1350, "output": 450, "total": 1800})
        self.assertEqual(base["requests"], 24)
        self.assertIsNone(base["cost_usd"])
        self.assertEqual(base["per_task"]["t1"]["passed"], 2)
        self.assertEqual(base["per_task"]["t2"]["passed"], 3)

        self.assertEqual(cand["runs"], 6)
        self.assertEqual(cand["passed"], 6)
        self.assertEqual(cand["tokens"], {"input": 2400, "output": 600, "total": 3000})
        self.assertEqual(cand["requests"], 36)
        self.assertIsNone(cand["cost_usd"])
        self.assertAlmostEqual(
            unblinded["reported"]["token_ratio"], 3000 / 1800, places=5
        )
        self.assertAlmostEqual(unblinded["reported"]["request_ratio"], 1.5, places=5)

    def test_caps_stop_execution_cleanly(self):
        tasks_list = ["t1", "t2", "t3"]

        # USD cap stops after 3 trials of $0.50 each (cap $1.50).
        usd_calls = []

        def _usd_runner(tid: str, rep: int) -> dict:
            usd_calls.append((tid, rep))
            return _make_run(tid, True, repeat=rep, cost_usd=0.5)

        blind_usd, _ = run_paired_comparison(
            tasks_list, _usd_runner, _usd_runner, repeats=3, max_budget_usd=1.5, seed=1
        )
        self.assertEqual(blind_usd["stop_reason"], "budget_cap")
        self.assertEqual(blind_usd["cap_triggered"], "budget_usd")
        self.assertEqual(len(usd_calls), 3)
        self.assertEqual(blind_usd["completed_runs"], 3)

        # Token cap stops once cumulative tokens reach/exceed cap.
        tok_calls = []

        def _tok_runner(tid: str, rep: int) -> dict:
            tok_calls.append((tid, rep))
            return _make_run(
                tid,
                True,
                repeat=rep,
                input_tokens=800,
                output_tokens=200,
                cost_usd=None,
            )

        blind_tok, _ = run_paired_comparison(
            tasks_list, _tok_runner, _tok_runner, repeats=3, max_tokens=2500, seed=2
        )
        self.assertEqual(blind_tok["stop_reason"], "budget_cap")
        self.assertEqual(blind_tok["cap_triggered"], "tokens")
        self.assertEqual(len(tok_calls), 3)
        self.assertEqual(blind_tok["totals"]["tokens"]["total"], 3000)

        # Request cap stops cleanly.
        req_calls = []

        def _req_runner(tid: str, rep: int) -> dict:
            req_calls.append((tid, rep))
            return _make_run(tid, True, repeat=rep, requests=2, cost_usd=None)

        blind_req, _ = run_paired_comparison(
            tasks_list, _req_runner, _req_runner, repeats=3, max_requests=4, seed=3
        )
        self.assertEqual(blind_req["stop_reason"], "budget_cap")
        self.assertEqual(blind_req["cap_triggered"], "requests")
        self.assertEqual(len(req_calls), 2)

        # Zero cap halts before executing any trial.
        zero_calls = []
        blind_zero, _ = run_paired_comparison(
            tasks_list,
            lambda tid, rep: zero_calls.append((tid, rep)) or _make_run(tid, True),
            lambda tid, rep: zero_calls.append((tid, rep)) or _make_run(tid, True),
            repeats=2,
            max_requests=0,
            seed=4,
        )
        self.assertEqual(blind_zero["stop_reason"], "budget_cap")
        self.assertEqual(blind_zero["completed_runs"], 0)
        self.assertFalse(blind_zero["regression_flagged"])
        self.assertEqual(zero_calls, [])

        # Hitting exact cap on the very last trial completes cleanly.
        blind_exact, _ = run_paired_comparison(
            ["t1"],
            lambda tid, rep: _make_run(tid, True, requests=2, cost_usd=1.0),
            lambda tid, rep: _make_run(tid, True, requests=2, cost_usd=1.0),
            repeats=1,
            max_budget_usd=2.0,
            max_requests=4,
            seed=5,
        )
        self.assertEqual(blind_exact["stop_reason"], "completed")
        self.assertIsNone(blind_exact["cap_triggered"])
        self.assertEqual(blind_exact["completed_runs"], 2)

    def test_unblind_rejects_mismatched_comparison_id(self):
        runs = [_make_run("t1", True, repeat=1)]
        blind, key = compare_results(["t1"], runs, runs, repeats=1, seed=1)
        bad_key = dict(key)
        bad_key["comparison_id"] = "000000" + "000000"
        with self.assertRaises(ValueError):
            unblind_comparison(blind, bad_key)

    def test_compare_integrates_with_score_worktree(self):
        parent = tempfile.mkdtemp(prefix="runner-eval-compare-wt-")
        try:
            repo = os.path.join(parent, "repo")
            os.makedirs(repo)
            _git(repo, "init", "-b", "main")
            _git(repo, "config", "user.email", "runner-eval@example.test")
            _git(repo, "config", "user.name", "runner-eval")
            os.makedirs(os.path.join(repo, "src"))
            Path(repo, "src/a.mjs").write_text(
                "export const n = 1;\n", encoding="utf-8"
            )
            _git(repo, "add", "src/a.mjs")
            _git(repo, "commit", "-m", "base")
            base = subprocess.check_output(
                ["git", "-C", repo, "rev-parse", "HEAD"], text=True
            ).strip()
            Path(repo, "src/a.mjs").write_text(
                "export const n = 2;\n", encoding="utf-8"
            )
            os.makedirs(os.path.join(repo, "test"))
            Path(repo, "test/a.test.mjs").write_text(
                "import test from 'node:test';\n"
                "import assert from 'node:assert/strict';\n"
                "import { n } from '../src/a.mjs';\n"
                "test('n is 2', () => { assert.equal(n, 2); });\n",
                encoding="utf-8",
            )
            _git(repo, "add", "src/a.mjs", "test/a.test.mjs")
            _git(repo, "commit", "-m", "gold")
            gold = subprocess.check_output(
                ["git", "-C", repo, "rev-parse", "HEAD"], text=True
            ).strip()
            task = {
                "id": "synthetic-compare",
                "suite": "cheap",
                "grade_mode": "tests",
                "owns": ["src/**", "test/**"],
                "source_paths": ["src/a.mjs"],
                "oracle_paths": ["test/a.test.mjs"],
                "gold": gold,
                "grade": [
                    {
                        "argv": ["node", "--test", "test/a.test.mjs"],
                        "cwd": "",
                        "timeout_seconds": 30,
                    }
                ],
            }

            def _score_fixture(fixed: bool, label: str):
                def _runner(_tid: str, rep: int) -> dict:
                    work = os.path.join(parent, f"wt-{label}-{rep}")
                    subprocess.check_call(
                        ["git", "-C", repo, "worktree", "add", "--detach", work, base],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                    subprocess.check_call(
                        ["git", "-C", work, "checkout", gold, "--", "test/a.test.mjs"],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
                    if fixed:
                        Path(work, "src/a.mjs").write_text(
                            "export const n = 2;\n", encoding="utf-8"
                        )
                    return score_worktree(
                        task,
                        work,
                        repo,
                        {
                            "harness": label,
                            "wall_seconds": 1.2,
                            "cost_usd": None,
                            "tokens": {"input": 500, "output": 120},
                            "requests": 2,
                        },
                    )

                return _runner

            blind, key = run_paired_comparison(
                [task["id"]],
                _score_fixture(True, "gold-arm"),
                _score_fixture(False, "broken-arm"),
                repeats=2,
                seed=9,
                baseline_label="gold-arm",
                candidate_label="broken-arm",
            )
            self.assertTrue(blind["regression_flagged"])
            self.assertEqual(blind["totals"]["requests"], 8)
            self.assertIsNone(blind["totals"]["cost_usd"])
            blob = json.dumps(blind).lower()
            self.assertNotIn("gold-arm", blob)
            self.assertNotIn("broken-arm", blob)
            unblinded = unblind_comparison(blind, key)
            self.assertEqual(unblinded["baseline"]["pass_rate"], 1.0)
            self.assertEqual(unblinded["candidate"]["pass_rate"], 0.0)
        finally:
            shutil.rmtree(parent, ignore_errors=True)

    def test_cli_compare_and_unblind(self):
        parent = tempfile.mkdtemp(prefix="runner-eval-cli-compare-")
        try:
            tasks_list = ["t1", "t2"]
            base_runs = [
                _make_run(tid, True, repeat=rep, requests=2, cost_usd=0.5)
                for tid in tasks_list
                for rep in range(1, 4)
            ]
            degraded_runs = [
                _make_run(tid, rep == 1, repeat=rep, requests=2, cost_usd=0.5)
                for tid in tasks_list
                for rep in range(1, 4)
            ]
            base_path = os.path.join(parent, "baseline.json")
            same_path = os.path.join(parent, "same.json")
            deg_path = os.path.join(parent, "degraded.jsonl")
            out_path = os.path.join(parent, "blind.json")
            key_path = os.path.join(parent, "key.json")

            Path(base_path).write_text(json.dumps(base_runs), encoding="utf-8")
            Path(same_path).write_text(json.dumps(base_runs), encoding="utf-8")
            Path(deg_path).write_text(
                "\n".join(json.dumps(r) for r in degraded_runs) + "\n", encoding="utf-8"
            )

            # Identical arms -> exit 0, blind output contains no identity strings.
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = cli_main(
                    [
                        "compare",
                        "--baseline",
                        base_path,
                        "--candidate",
                        same_path,
                        "--repeats",
                        "3",
                        "--seed",
                        "7",
                        "--out",
                        out_path,
                        "--key-out",
                        key_path,
                    ]
                )
            self.assertEqual(rc, 0)
            blind_text = Path(out_path).read_text(encoding="utf-8")
            self.assertNotIn("baseline", blind_text.lower())
            self.assertNotIn("candidate", blind_text.lower())
            blind_data = json.loads(blind_text)
            self.assertFalse(blind_data["regression_flagged"])

            # Unblind CLI joins blind packet and separate key.
            ubuf = io.StringIO()
            with contextlib.redirect_stdout(ubuf):
                rc_unblind = cli_main(
                    ["unblind", "--result", out_path, "--key", key_path]
                )
            self.assertEqual(rc_unblind, 0)
            unblinded = json.loads(ubuf.getvalue())
            self.assertEqual(unblinded["baseline"]["label"], "baseline.json")
            self.assertEqual(unblinded["candidate"]["label"], "same.json")

            # Degraded candidate -> exit 1 normally, exit 0 under --report-only.
            dbuf = io.StringIO()
            with contextlib.redirect_stdout(dbuf):
                rc_deg = cli_main(
                    [
                        "compare",
                        "--baseline",
                        base_path,
                        "--candidate",
                        deg_path,
                        "--repeats",
                        "3",
                        "--seed",
                        "7",
                    ]
                )
            self.assertEqual(rc_deg, 1)
            self.assertTrue(json.loads(dbuf.getvalue())["regression_flagged"])

            rbuf = io.StringIO()
            with contextlib.redirect_stdout(rbuf):
                rc_rep = cli_main(
                    [
                        "compare",
                        "--baseline",
                        base_path,
                        "--candidate",
                        deg_path,
                        "--repeats",
                        "3",
                        "--seed",
                        "7",
                        "--report-only",
                    ]
                )
            self.assertEqual(rc_rep, 0)
            self.assertTrue(json.loads(rbuf.getvalue())["regression_flagged"])

            # Cap flag on CLI stops cleanly with budget_cap.
            cbuf = io.StringIO()
            with contextlib.redirect_stdout(cbuf):
                rc_cap = cli_main(
                    [
                        "compare",
                        "--baseline",
                        base_path,
                        "--candidate",
                        same_path,
                        "--repeats",
                        "3",
                        "--max-requests",
                        "4",
                        "--seed",
                        "7",
                    ]
                )
            self.assertEqual(rc_cap, 0)
            cap_data = json.loads(cbuf.getvalue())
            self.assertEqual(cap_data["stop_reason"], "budget_cap")
            self.assertEqual(cap_data["cap_triggered"], "requests")
            self.assertEqual(cap_data["completed_runs"], 2)

            # Harness dry-run does not execute model binaries.
            drybuf = io.StringIO()
            with contextlib.redirect_stdout(drybuf):
                rc_dry = cli_main(
                    [
                        "compare",
                        "--baseline",
                        "claude",
                        "--candidate",
                        "codex",
                        "--suite",
                        "cheap",
                    ]
                )
            self.assertEqual(rc_dry, 0)
            dry_data = json.loads(drybuf.getvalue())
            self.assertTrue(dry_data["dry_run"])
            self.assertEqual(len(dry_data["task_ids"]), 3)
        finally:
            shutil.rmtree(parent, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
