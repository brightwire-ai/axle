#!/usr/bin/env python3
"""Unit tests for work_topology toolkit (no network)."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))

import card_trace  # noqa: E402
import merge_jsonl  # noqa: E402
import reduce_findings  # noqa: E402
import route_topology  # noqa: E402
import scorecard  # noqa: E402


class ReduceTests(unittest.TestCase):
    def test_dedupe_and_malformed(self):
        raw = [
            {"claim": "A", "source": "s1", "confidence": 0.9},
            {"claim": "A", "source": "s1", "confidence": 0.8},  # dup
            {"claim": "", "source": "s2"},  # malformed
            {"claim": "B", "source": "s2", "confidence": 0.2},
            "not-a-dict",
        ]
        out = reduce_findings.reduce_findings(raw, min_confidence=0.3)
        self.assertEqual(out["stats"]["kept"], 1)
        self.assertEqual(out["stats"]["dropped_dupes"], 1)
        self.assertGreaterEqual(out["stats"]["dropped_malformed"], 1)
        self.assertEqual(out["findings"][0]["claim"], "A")


class MergeTests(unittest.TestCase):
    def test_merge(self):
        with tempfile.TemporaryDirectory() as td:
            p1 = Path(td) / "w1.jsonl"
            p2 = Path(td) / "w2.jsonl"
            p1.write_text('{"claim":"x"}\n\nnotjson\n{"claim":"y"}\n')
            p2.write_text('{"claim":"z"}\n')
            out = merge_jsonl.merge_jsonl([p1, p2])
            self.assertEqual(out["stats"]["ok"], 3)
            self.assertEqual(out["stats"]["bad"], 1)


class RouteTests(unittest.TestCase):
    def test_t3_has_code_reduce(self):
        r = route_topology.route(["T3_map_reduce_verify"])
        roles = [n["role"] for n in r["nodes"]]
        self.assertIn("reduce", roles)
        reduce_node = next(n for n in r["nodes"] if n["role"] == "reduce")
        self.assertTrue(reduce_node.get("prefer_code"))
        self.assertEqual(r["policy"]["budget_context_default"], "full")

    def test_recipe_incident(self):
        r = route_topology.route([], recipe="R_incident")
        self.assertEqual(r["topologies"][0], "T4_escalation")

    def test_critical_path_feeders_before_join(self):
        r = route_topology.route(
            ["T2_fork_join"],
            critical_path=["join-report"],
            card_names=["w1", "w2", "join-report"],
        )
        # workers before join on the path
        self.assertEqual(r["dispatch_order"][-1], "join-report")
        self.assertLess(
            r["dispatch_order"].index("w1"), r["dispatch_order"].index("join-report")
        )

    def test_t3_path_order(self):
        r = route_topology.route(
            ["T3_map_reduce_verify"],
            critical_path=["reduce", "verify", "synthesize"],
            card_names=["map-a", "map-b", "reduce", "verify", "synthesize"],
        )
        self.assertEqual(r["dispatch_order"][:2], ["map-a", "map-b"])
        self.assertEqual(r["dispatch_order"][2:], ["reduce", "verify", "synthesize"])


class ScorecardTests(unittest.TestCase):
    def test_parse_validate(self):
        md = """
## TOPOLOGY_SCORECARD
- topology_or_recipe: T3_map_reduce_verify
- width_budget: 4
- width_actual_peak_ip: 3
- critical_path_note: reduce
- verifier_kills: 2
- kickbacks: 1
- human_interventions: 0
- fanout_useful_over_workers: 3/3
- missing_workers_visible: no
- t8_log_appended: yes
- residuals: none
"""
        data = scorecard.parse_scorecard(md)
        self.assertIsNotNone(data)
        self.assertEqual(scorecard.validate(data), [])

    def test_kill_rate_signal(self):
        cards = [
            {
                "verifier_kills": "0",
                "verifier_passes": "5",
                "kickbacks": "0",
                "human_interventions": "0",
            },
            {
                "verifier_kills": "4",
                "verifier_passes": "1",
                "kickbacks": "2",
                "human_interventions": "0",
            },
        ]
        # aggregate uses kills+passes when verifier_passes present
        a0 = scorecard.aggregate([cards[0]])
        self.assertEqual(a0["signal"], "theater_risk")
        a1 = scorecard.aggregate([cards[1]])
        self.assertEqual(a1["signal"], "worker_quality_risk")


class TraceTests(unittest.TestCase):
    def test_append_and_validate(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "t.jsonl"
            card_trace.append_record(
                p,
                {
                    "task_name": "map-1",
                    "topology": "T3_map_reduce_verify",
                    "role": "map",
                    "verifier_verdict": "n/a",
                    "edge_out_hash": card_trace.edge_hash({"claim": "x"}),
                },
            )
            card_trace.append_record(
                p,
                {
                    "task_name": "verify",
                    "topology": "T3_map_reduce_verify",
                    "role": "verify",
                    "verifier_verdict": "kill",
                },
            )
            v = card_trace.validate_file(p)
            self.assertEqual(v["ok_lines"], 2)
            self.assertEqual(v["kills"], 1)


class CliSmoke(unittest.TestCase):
    def test_clis(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            raw = td / "raw.json"
            raw.write_text(json.dumps([{"claim": "A", "source": "s", "confidence": 1}]))
            r = subprocess.run(
                [sys.executable, str(ROOT / "reduce_findings.py"), "--in", str(raw)],
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertIn("findings", r.stdout)
            r2 = subprocess.run(
                [
                    sys.executable,
                    str(ROOT / "route_topology.py"),
                    "--recipe",
                    "R_fleet_scan",
                ],
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertIn("T3_map_reduce_verify", r2.stdout)


if __name__ == "__main__":
    unittest.main()
