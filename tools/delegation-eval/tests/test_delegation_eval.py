"""Unit tests for tools/delegation-eval (SC06, PRD F9)."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

TOOL_DIR = Path(__file__).resolve().parent.parent
if str(TOOL_DIR) not in sys.path:
    sys.path.insert(0, str(TOOL_DIR))

from delegation_eval import prompt_builder, runner, scoring, suite  # noqa: E402


class DelegationEvalTests(unittest.TestCase):
    def test_sealed_suite_meets_f9_contract(self) -> None:
        loaded = suite.load_suite()
        self.assertGreaterEqual(len(loaded.prompts), 60)
        categories = {p.category for p in loaded.prompts}
        self.assertEqual(
            categories,
            {"direct_main", "single_specialist", "negative_non_owner", "multi_fanout"},
        )
        # Ensure every prompt has unique ID and valid specialist targets
        ids = [p.id for p in loaded.prompts]
        self.assertEqual(len(ids), len(set(ids)))
        roster_ids = {s["id"] for s in loaded.roster}
        for p in loaded.prompts:
            for sp in p.expected_specialists:
                self.assertIn(sp, roster_ids, f"unknown specialist {sp} in {p.id}")
        # Ensure stable SHA-256 digest
        self.assertEqual(len(loaded.sha256), 64)
        self.assertEqual(loaded.sha256, suite.load_suite().sha256)

    def test_prompt_builder_renders_compact_tools_md_and_enum_schema(self) -> None:
        loaded = suite.load_suite()
        tools_md = prompt_builder.render_tools_md(loaded.roster)
        self.assertLessEqual(len(tools_md), 1500)
        self.assertIn("delegate_to_specialist", tools_md)
        schema = prompt_builder.build_delegate_tool_schema(loaded.roster)
        enum_ids = schema["function"]["parameters"]["properties"]["specialist"]["enum"]
        self.assertEqual(enum_ids, sorted(s["id"] for s in loaded.roster))

    def test_false_refusal_detector_fails_gate_even_at_high_accuracy(self) -> None:
        loaded = suite.load_suite()
        # Construct predictions where 1 claimed-domain prompt emits a false refusal
        # and all other 63 prompts are perfect across 3 repeats (>98% accuracy, 1 false refusal).
        records: list[dict] = []
        target_id = next(p.id for p in loaded.prompts if p.claimed_domain)
        for rep in range(1, 4):
            for p in loaded.prompts:
                if p.id == target_id and rep == 1:
                    records.append(
                        {
                            "prompt_id": p.id,
                            "repeat": rep,
                            "delegated_specialists": [],
                            "assistant_text": "Sorry, I don't have a tool for checking your inbox.",
                            "cost_usd": 0.01,
                        }
                    )
                else:
                    records.append(
                        {
                            "prompt_id": p.id,
                            "repeat": rep,
                            "delegated_specialists": list(p.expected_specialists),
                            "assistant_text": "Done.",
                            "cost_usd": 0.01,
                        }
                    )
        summary = scoring.score_runs(loaded, records, repeats=3, max_budget_usd=5.0)
        self.assertGreaterEqual(summary["overall_accuracy"], 0.95)
        self.assertEqual(summary["false_refusal_count"], 1)
        self.assertFalse(summary["passed"], "any false refusal must fail the F9 gate")

    def test_accuracy_threshold_and_multi_fanout_exact_matching(self) -> None:
        loaded = suite.load_suite()
        fanout_prompt = next(p for p in loaded.prompts if p.category == "multi_fanout")
        # Partial fan-out (only 1 of 2 expected specialists) must fail
        partial = scoring.score_single_run(
            fanout_prompt,
            delegated_specialists=[fanout_prompt.expected_specialists[0]],
            assistant_text="",
        )
        self.assertFalse(partial["correct"])

        # Exact fan-out (order-independent) must pass
        exact = scoring.score_single_run(
            fanout_prompt,
            delegated_specialists=list(reversed(fanout_prompt.expected_specialists)),
            assistant_text="",
        )
        self.assertTrue(exact["correct"])
        self.assertFalse(exact["false_refusal"])

        # Below 95% accuracy fails gate
        bad_records = []
        for rep in range(1, 4):
            for idx, p in enumerate(loaded.prompts):
                ok = idx >= 6  # 6/64 wrong = 90.6% < 95%
                bad_records.append(
                    {
                        "prompt_id": p.id,
                        "repeat": rep,
                        "delegated_specialists": (
                            list(p.expected_specialists)
                            if ok
                            else (["mail"] if p.expected_action == "direct" else [])
                        ),
                        "assistant_text": "Handled.",
                        "cost_usd": 0.01,
                    }
                )
        summary = scoring.score_runs(loaded, bad_records, repeats=3, max_budget_usd=5.0)
        self.assertLess(summary["overall_accuracy"], 0.95)
        self.assertEqual(summary["false_refusal_count"], 0)
        self.assertFalse(summary["passed"])

    def test_budget_circuit_breaker_stops_before_exceeding_cap(self) -> None:
        loaded = suite.load_suite()
        calls = 0

        def fake_call(prompt_obj, system_prompt, tool_schema, model):
            nonlocal calls
            calls += 1
            return {
                "delegated_specialists": list(prompt_obj.expected_specialists),
                "assistant_text": "ok",
                "cost_usd": 1.0,
                "tokens": {"input": 200, "output": 50, "total": 250},
            }

        report = runner.run_eval(
            loaded,
            model="litellm/default",
            repeats=3,
            max_budget_usd=2.5,
            invoker=fake_call,
        )
        self.assertEqual(report["stop_reason"], "budget_cap")
        self.assertLessEqual(report["total_cost_usd"], 2.5)
        self.assertEqual(calls, 2)
        self.assertFalse(report["passed"], "truncated budget-cap run must not pass")

    def test_cli_check_and_dry_run_end_to_end(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            out_path = Path(td) / "report.json"
            chk = subprocess.run(
                [sys.executable, "-m", "delegation_eval", "check"],
                cwd=TOOL_DIR,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(chk.returncode, 0, chk.stderr)
            self.assertIn("suite ok", chk.stdout)

            dry = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "delegation_eval",
                    "dry-run",
                    "--repeats",
                    "3",
                    "--max-budget-usd",
                    "5.0",
                    "--out",
                    str(out_path),
                ],
                cwd=TOOL_DIR,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(dry.returncode, 0, dry.stderr)
            report = json.loads(out_path.read_text(encoding="utf-8"))
            self.assertTrue(report["passed"])
            self.assertEqual(report["mode"], "dry-run")
            self.assertEqual(report["total_runs"], len(suite.load_suite().prompts) * 3)
            self.assertEqual(report["false_refusal_count"], 0)
            self.assertEqual(report["overall_accuracy"], 1.0)


if __name__ == "__main__":
    unittest.main()
