"""Packet rules the plan states in prose (ME01 acceptance 1): prompt text, zero cost, rank policy, floor."""

from __future__ import annotations

import copy

import pytest
from modeleval.packet import PacketError, packet_problems, validate_packet


def test_valid_packet_passes(valid_packet):
    assert validate_packet(valid_packet) is valid_packet


def test_prompt_text_key_is_rejected(valid_packet):
    p = copy.deepcopy(valid_packet)
    p["roles"][0]["candidates"][0]["metrics"] = {"review_catch": 0.9}
    p["notes"] = "fine"
    p["roles"][0]["prompt"] = (
        "You are a reviewer..."  # additionalProperties catches this in-schema
    )
    problems = packet_problems(p)
    assert any("prompt" in x for x in problems)


def test_long_string_is_rejected_as_prompt_text(valid_packet):
    p = copy.deepcopy(valid_packet)
    p["notes"] = "x" * 2001
    problems = packet_problems(p)
    assert any("exceeds" in x or "maxLength" in x for x in problems)


def test_forbidden_key_nested_is_rejected():
    from modeleval.packet import prompt_text_problems

    assert prompt_text_problems({"a": [{"messages": []}]}) == [
        "/a/0/messages: key 'messages' looks like prompt content; packets carry numbers only"
    ]


def test_zero_cost_candidate_must_be_disqualified(valid_packet):
    p = copy.deepcopy(valid_packet)
    p["roles"][0]["candidates"][1]["spend_usd"] = 0
    problems = packet_problems(p)
    assert any("spend_usd is 0 but verdict" in x for x in problems)
    assert any("no_spend_data" in x for x in problems)


def test_zero_cost_candidate_ok_when_disqualified(valid_packet):
    p = copy.deepcopy(valid_packet)
    c = p["roles"][0]["candidates"][1]
    c.update({"spend_usd": 0, "verdict": "disqualified", "reason": "no spend rows"})
    p["disqualified"] = [{"model": c["model"], "reason": "no_spend_data"}]
    p["recommendation"] = "hold"
    del p["pr_url"]
    assert packet_problems(p) == []


@pytest.mark.parametrize("policy", ["quality_only", "cost_only", "", None])
def test_rank_policy_must_be_value_above_floor(valid_packet, policy):
    p = copy.deepcopy(valid_packet)
    p["rank_policy"] = policy
    assert any("rank_policy" in x for x in packet_problems(p))


def test_empty_floor_is_rejected(valid_packet):
    p = copy.deepcopy(valid_packet)
    p["floor"] = []
    assert any("floor" in x for x in packet_problems(p))


def test_floor_fail_cannot_win(valid_packet):
    p = copy.deepcopy(valid_packet)
    p["roles"][0]["candidates"][1]["floor_pass"] = False
    assert any("floor_pass false" in x for x in packet_problems(p))


def test_unequal_n_is_rejected(valid_packet):
    p = copy.deepcopy(valid_packet)
    p["roles"][0]["candidates"][1]["n_items"] = 10
    assert any("unequal n_items" in x for x in packet_problems(p))


def test_pr_recommendation_requires_decide_split_and_a_winner(valid_packet):
    p = copy.deepcopy(valid_packet)
    p["split"] = "smoke"
    assert any("split" in x for x in packet_problems(p))
    q = copy.deepcopy(valid_packet)
    q["roles"][0]["candidates"][1]["verdict"] = "hold"
    assert any("no candidate has a replace" in x for x in packet_problems(q))


def test_win_rate_requires_judge(valid_packet):
    p = copy.deepcopy(valid_packet)
    del p["judge"]
    assert any("names no judge" in x for x in packet_problems(p))


def test_a6_tier_shape_still_validates(valid_packet):
    """The auto-router PRD's chat-tier packet (tiers[] instead of roles[]) is unchanged by the extension."""
    p = copy.deepcopy(valid_packet)
    p["kind"] = "tier_bakeoff"
    p["tiers"] = p.pop("roles")
    p["tiers"][0]["alias"] = "complex"
    p["tier_shape"] = {
        "complex_vs_medium_gap": 12.0,
        "simple_vs_medium_cost_ratio": 0.4,
        "recommendation": "keep_three",
    }
    assert packet_problems(p) == []


def test_validate_packet_raises_with_all_problems(valid_packet):
    p = copy.deepcopy(valid_packet)
    p["rank_policy"] = "quality_only"
    p["floor"] = []
    with pytest.raises(PacketError) as ei:
        validate_packet(p)
    assert len(ei.value.problems) >= 2


# --- builders shared by every runner (bucket 1 runners use them today) -----------------------------


def test_new_packet_has_every_required_field_and_holds_by_default():
    from modeleval.packet import RUN_ID_RE, new_packet

    pk = new_packet(
        "classifier_fixtures",
        "router-fixtures",
        task_set_id="legacy-smoke@abcdef123456",
        split="smoke",
        floor=[{"metric": "macro_f1", "op": ">=", "value": 0.8}],
        router_config_id="cfg@0123456789ab",
        classifier={
            "n": 1,
            "accuracy": 1.0,
            "macro_f1": 1.0,
            "over_escalation": 0.0,
            "under_routing": 0.0,
            "under_routing_gold_complex": 0.0,
            "confusion": {"simple->simple": 1},
            "floor_pass": True,
        },
    )
    assert (
        RUN_ID_RE.match(pk["run_id"]) and pk["eval_key_alias"] == f"eval-{pk['run_id']}"
    )
    assert pk["rank_policy"] == "value_above_floor" and pk["recommendation"] == "hold"
    assert packet_problems(pk) == []


def test_write_packet_refuses_invalid_and_writes_valid(tmp_path, valid_packet):
    from modeleval.packet import new_run_id, write_packet

    path = write_packet(valid_packet, tmp_path)
    assert path.exists() and path.name == valid_packet["run_id"] + ".json"
    bad = copy.deepcopy(valid_packet)
    bad["rank_policy"] = "cost_only"
    with pytest.raises(PacketError):
        write_packet(bad, tmp_path)
    with pytest.raises(ValueError):
        new_run_id("Bad Slug!")
