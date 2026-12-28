"""Repro and verification tests for F15 sampled build-rubric scorer."""

from __future__ import annotations

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from runner_eval.__main__ import main as cli_main  # noqa: E402
from runner_eval.rubric import (  # noqa: E402
    DEFAULT_MIN_LEDGER_BUILDS,
    DEFAULT_PER_RUN_BUDGET_CAP_USD,
    RUBRIC_REPORT_SCHEMA,
    RUBRIC_SCHEMA,
    load_rubric,
    score_sampled_builds,
    select_build_sample,
    validate_rubric,
)


def _make_ledger(
    count: int, *, status: str = "succeeded", prefix: str = "bld"
) -> list[dict]:
    return [
        {
            "build_id": f"{prefix}-{i:03d}",
            "target": "dashboard" if i % 2 == 0 else "site",
            "track": "quick",
            "status": status,
            "commit": f"{i:040x}",
        }
        for i in range(1, count + 1)
    ]


class RubricTests(unittest.TestCase):
    def test_default_rubric_loads_and_validates(self) -> None:
        rubric = load_rubric()
        self.assertEqual(rubric["schema"], RUBRIC_SCHEMA)
        self.assertEqual(rubric["id"], "spoke-build.v1")
        self.assertTrue(rubric["report_only"])
        self.assertEqual(rubric["min_ledger_builds"], DEFAULT_MIN_LEDGER_BUILDS)
        self.assertEqual(validate_rubric(rubric), [])
        criteria_ids = {c["id"] for c in rubric["criteria"]}
        self.assertTrue(
            {
                "target_contract_met",
                "schema_and_checks_green",
                "no_secret_or_scope_creep",
                "reversible_and_clear",
            }.issubset(criteria_ids)
        )

    def test_below_twenty_finished_builds_skips_without_calling_judge(self) -> None:
        calls: list[str] = []

        def _judge(build: dict, _rubric: dict) -> dict:
            calls.append(build["build_id"])
            return {"criteria": {}}

        # 19 finished + 5 running = 24 total rows, still < 20 finished builds.
        ledger = _make_ledger(19, status="succeeded") + _make_ledger(
            5, status="running", prefix="wip"
        )
        report = score_sampled_builds(ledger, _judge, seed=7)
        self.assertEqual(report["schema"], RUBRIC_REPORT_SCHEMA)
        self.assertTrue(report["report_only"])
        self.assertFalse(report["activated"])
        self.assertEqual(report["skipped_reason"], "below_min_ledger_builds")
        self.assertEqual(report["stop_reason"], "skipped_below_min_ledger")
        self.assertFalse(report["stopped_at_budget_cap"])
        self.assertEqual(report["ledger_finished_builds"], 19)
        self.assertEqual(report["min_ledger_builds"], 20)
        self.assertEqual(report["sampled_count"], 0)
        self.assertEqual(report["scored_count"], 0)
        self.assertIsNone(report["pass_rate"])
        self.assertEqual(calls, [])

    def test_twenty_or_more_builds_sampled_deterministically_and_scored(self) -> None:
        ledger = _make_ledger(25, status="accepted")
        sample_a = select_build_sample(ledger, sample_rate=0.2, max_sample=10, seed=42)
        sample_b = select_build_sample(
            list(reversed(ledger)), sample_rate=0.2, max_sample=10, seed=42
        )
        self.assertTrue(sample_a["eligible"])
        self.assertEqual(len(sample_a["selected"]), 5)
        self.assertEqual(
            [b["build_id"] for b in sample_a["selected"]],
            [b["build_id"] for b in sample_b["selected"]],
        )

        # Deterministic offline judge: odd-index builds fail a required criterion.
        def _judge(build: dict, rubric: dict) -> dict:
            num = int(build["build_id"].split("-")[1])
            passing = num % 2 == 0
            return {
                "judge_model": "offline-test-judge",
                "cost_usd": None,
                "tokens": {"input": 300, "output": 80},
                "requests": 1,
                "criteria": {
                    c["id"]: {
                        "score": 1.0 if passing else 0.0,
                        "reason": (
                            "checks green"
                            if passing
                            else "leaked token ghs_secretvalue123"
                        ),
                    }
                    for c in rubric["criteria"]
                },
            }

        report = score_sampled_builds(
            ledger, _judge, sample_rate=0.2, max_sample=10, seed=42
        )
        self.assertTrue(report["activated"])
        self.assertTrue(report["report_only"])
        self.assertEqual(report["stop_reason"], "completed")
        self.assertFalse(report["stopped_at_budget_cap"])
        self.assertEqual(report["sampled_count"], 5)
        self.assertEqual(report["scored_count"], 5)
        self.assertEqual(report["passed_count"] + report["failed_count"], 5)
        # Unknown USD stays None, never coerced to 0.
        self.assertIsNone(report["totals"]["cost_usd"])
        self.assertEqual(report["totals"]["requests"], 5)
        self.assertEqual(report["totals"]["tokens"]["total"], 1900)
        # Secret shapes in judge rationales are redacted.
        blob = json.dumps(report)
        self.assertNotIn("ghs_secretvalue123", blob)

    def test_budget_cap_stops_judge_loop_and_records_flag(self) -> None:
        ledger = _make_ledger(30, status="succeeded")
        calls = 0

        def _expensive_judge(build: dict, rubric: dict) -> dict:
            nonlocal calls
            calls += 1
            return {
                "cost_usd": 10.0,
                "tokens": {"input": 1000, "output": 200},
                "requests": 1,
                "criteria": {
                    c["id"]: {"score": 1.0, "reason": "ok"} for c in rubric["criteria"]
                },
            }

        report = score_sampled_builds(
            ledger,
            _expensive_judge,
            sample_rate=0.5,
            max_sample=10,
            max_budget_usd=DEFAULT_PER_RUN_BUDGET_CAP_USD,
            seed=9,
        )
        self.assertTrue(report["activated"])
        self.assertTrue(report["stopped_at_budget_cap"])
        self.assertEqual(report["stop_reason"], "budget_cap")
        self.assertEqual(report["cap_triggered"], "budget_usd")
        self.assertEqual(calls, 3)
        self.assertEqual(report["scored_count"], 3)
        self.assertLess(report["scored_count"], report["sampled_count"])

    def test_missing_criterion_fails_closed(self) -> None:
        ledger = _make_ledger(20, status="succeeded")

        def _partial_judge(_build: dict, _rubric: dict) -> dict:
            return {
                "criteria": {
                    "target_contract_met": {"score": 1.0, "reason": "ok"},
                }
            }

        report = score_sampled_builds(
            ledger, _partial_judge, sample_rate=0.05, max_sample=1, seed=1
        )
        self.assertEqual(report["scored_count"], 1)
        self.assertEqual(report["passed_count"], 0)
        self.assertFalse(report["scores"][0]["pass"])
        self.assertGreater(len(report["scores"][0]["missing_criteria"]), 0)

    def test_cli_score_rubric_skips_below_twenty_builds(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rubric-cli-") as tmp:
            ledger_path = Path(tmp) / "ledger.json"
            out_path = Path(tmp) / "report.json"
            ledger_path.write_text(
                json.dumps(_make_ledger(12, status="succeeded")), encoding="utf-8"
            )
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = cli_main(
                    [
                        "score-rubric",
                        "--ledger",
                        str(ledger_path),
                        "--out",
                        str(out_path),
                    ]
                )
            self.assertEqual(rc, 0)
            data = json.loads(out_path.read_text(encoding="utf-8"))
            self.assertFalse(data["activated"])
            self.assertEqual(data["skipped_reason"], "below_min_ledger_builds")

    def test_zero_budget_cap_and_cli_twenty_plus_dry_run_and_min_threshold_validation(
        self,
    ) -> None:
        bad_rubric = load_rubric()
        bad_rubric["min_ledger_builds"] = 5
        self.assertTrue(validate_rubric(bad_rubric))

        called = False

        def _never_called(_b: dict, _r: dict) -> dict:
            nonlocal called
            called = True
            return {"criteria": {}}

        zero_report = score_sampled_builds(
            _make_ledger(20, status="succeeded"),
            _never_called,
            max_budget_usd=0.0,
            seed=3,
        )
        self.assertFalse(called)
        self.assertTrue(zero_report["stopped_at_budget_cap"])
        self.assertEqual(zero_report["cap_triggered"], "budget_usd")
        self.assertEqual(zero_report["scored_count"], 0)

        with tempfile.TemporaryDirectory(prefix="rubric-cli-20-") as tmp:
            ledger_path = Path(tmp) / "ledger.json"
            ledger_path.write_text(
                json.dumps(_make_ledger(25, status="succeeded")), encoding="utf-8"
            )
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = cli_main(
                    ["score-rubric", "--ledger", str(ledger_path), "--seed", "42"]
                )
            self.assertEqual(rc, 0)
            plan = json.loads(buf.getvalue())
            self.assertTrue(plan["activated"])
            self.assertTrue(plan["dry_run"])
            self.assertEqual(plan["sampled_count"], 5)


if __name__ == "__main__":
    unittest.main()
