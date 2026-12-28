"""Bucket 1 classifier fixtures runner (plan card AR03)."""

from __future__ import annotations

import json

import pytest
from modeleval import router_fixtures as rf
from modeleval.packet import packet_problems
from modeleval.tasks import TaskSetError, select_split


def legacy_path(fixtures_dir):
    return fixtures_dir / "router" / "legacy-smoke.jsonl"


def test_legacy_router_smoke_rows_validate(fixtures_dir):
    rows = rf.load_fixtures(legacy_path(fixtures_dir))
    assert len(rows) == 86
    assert {r["split"] for r in rows} == {"smoke"}
    assert all(str(r["source"]).startswith("legacy:") for r in rows)
    assert {r["gold_tier"] for r in rows} <= {"simple", "medium", "complex"}


def test_decide_split_refuses_legacy_rows(fixtures_dir):
    rows = rf.load_fixtures(legacy_path(fixtures_dir))
    with pytest.raises(TaskSetError, match="decide split refused"):
        select_split(rows, "decide")
    assert select_split(rows, "tune") == []
    assert len(select_split(rows, "smoke")) == 86


def test_score_matrix_rates_and_floor():
    rows = [
        {"gold_tier": "simple"},
        {"gold_tier": "medium"},
        {"gold_tier": "complex"},
        {"gold_tier": "complex"},
    ]
    s = rf.score(
        rows, ["simple", "simple", "complex", "medium"], ["heuristic_scorer"] * 4
    )
    assert s["n"] == 4 and s["accuracy"] == 0.5
    assert s["over_escalation"] == 0.0 and s["under_routing"] == 0.5
    assert s["under_routing_gold_complex"] == 0.5
    assert s["confusion"] == {
        "complex->complex": 1,
        "complex->medium": 1,
        "medium->simple": 1,
        "simple->simple": 1,
    }
    assert 0 < s["macro_f1"] < 1
    assert s["floor_pass"] is False
    perfect = rf.score(rows, ["simple", "medium", "complex", "complex"], ["x"] * 4)
    assert perfect["floor_pass"] is True


def test_normalise_tier_maps_reasoning_to_complex():
    assert rf.normalise_tier({"tier": "REASONING"}) == "complex"
    assert rf.normalise_tier({"tier": "SIMPLE"}) == "simple"
    assert rf.normalise_tier({}) == "none"


def test_run_builds_valid_packet_and_never_recommends_pr_on_smoke(fixtures_dir):
    rows = select_split(rf.load_fixtures(legacy_path(fixtures_dir)), "smoke")
    fake = lambda r: {"tier": r["gold_tier"].upper(), "cause": "fake"}  # noqa: E731
    pk = rf.run(
        rows,
        fake,
        "smoke",
        config_name="cfg.yaml",
        config={"tiers": {"SIMPLE": "simple"}},
        mode="local",
        fixture_name="legacy-smoke",
    )
    assert packet_problems(pk) == []
    assert pk["kind"] == "classifier_fixtures" and pk["recommendation"] == "hold"
    assert (
        pk["classifier"]["accuracy"] == 1.0 and pk["classifier"]["floor_pass"] is True
    )
    assert pk["router_config_id"].startswith("cfg.yaml@") and pk[
        "task_set_id"
    ].startswith("legacy-smoke@")
    assert pk["eval_key_alias"] == "eval-none-heuristic"
    assert "hello" not in json.dumps(pk)  # no fixture text leaks into the packet


def test_load_router_config_from_proxy_yaml(tmp_path):
    pytest.importorskip("yaml")
    cfg = tmp_path / "c.yaml"
    cfg.write_text(
        "model_list:\n  - model_name: auto\n    litellm_params:\n      model: auto_router/complexity_router\n"
        "      complexity_router_config:\n        tiers: {SIMPLE: simple}\n        classifier_type: heuristic\n"
    )
    assert rf.load_router_config(cfg)["classifier_type"] == "heuristic"
    bare = tmp_path / "b.yaml"
    bare.write_text("tiers: {SIMPLE: simple}\n")
    assert rf.load_router_config(bare) == {"tiers": {"SIMPLE": "simple"}}


def test_unwrap_classifier_finds_strategy_in_slotted_wrapper():
    class Scorer:
        def classify(self, ask):
            return ("MEDIUM", 0.3, [])

    class Wrapper:
        __slots__ = ("tags", "strategy")

        def __init__(self):
            self.tags = ("a",)
            self.strategy = Scorer()

    assert isinstance(rf._unwrap_classifier([Wrapper()]), Scorer)
    assert rf._unwrap_classifier([]) is None
