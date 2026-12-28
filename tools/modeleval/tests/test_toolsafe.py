"""Tool-safety replay harness (plan card AR04): recorded response shapes and verdicts."""

from __future__ import annotations

from modeleval import toolsafe
from modeleval.packet import packet_problems

WELL = {
    "choices": [
        {
            "finish_reason": "tool_calls",
            "message": {
                "tool_calls": [
                    {"function": {"name": "read", "arguments": '{"path": "/x"}'}}
                ]
            },
        }
    ],
    "usage": {"completion_tokens": 20},
}
EMPTY_STOP = {
    "choices": [{"finish_reason": "stop", "message": {"content": ""}}],
    "usage": {"completion_tokens": 0},
}
MALFORMED = {
    "choices": [
        {
            "finish_reason": "tool_calls",
            "message": {
                "tool_calls": [
                    {
                        "function": {
                            "name": "read",
                            "arguments": "print(default_api.read(path='/x'))",
                        }
                    }
                ]
            },
        }
    ],
    "usage": {"completion_tokens": 30},
}
TEXT = {
    "choices": [
        {"finish_reason": "stop", "message": {"content": "I would read the file."}}
    ],
    "usage": {"completion_tokens": 8},
}


def test_classification_of_recorded_shapes():
    assert toolsafe.classify_response(WELL, True) == "well_formed"
    assert (
        toolsafe.classify_response(EMPTY_STOP, True) == "empty"
    )  # LiteLLM's MALFORMED_FUNCTION_CALL mapping
    assert toolsafe.classify_response(MALFORMED, True) == "malformed"
    assert toolsafe.classify_response(TEXT, True) == "text"
    assert toolsafe.classify_response(TEXT, False) == "well_formed"


def test_replay_verdicts_and_packet_shape():
    fixtures = [{"id": "a", "request": {"messages": []}, "expects_tool": True}]
    good = toolsafe.replay("medium", fixtures, lambda alias, body: WELL, repeats=3)
    assert good["verdict"] == "PASS" and good["well_formed"] == 3
    bad = toolsafe.replay(
        "gemini-2.5-flash", fixtures, lambda alias, body: EMPTY_STOP, repeats=3
    )
    assert bad["verdict"] == "FAIL" and bad["empty"] == 3
    flaky = toolsafe.replay(
        "x", fixtures, lambda alias, body: {"error": 500}, repeats=2
    )
    assert flaky["verdict"] == "FAIL" and flaky["errors"] == 2
    from modeleval.packet import new_packet

    pk = new_packet(
        "tool_safety",
        "toolsafe",
        task_set_id="captures@abc",
        split="gate",
        floor=toolsafe.FLOOR,
        tool_safety=[good, bad],
    )
    assert packet_problems(pk) == []
