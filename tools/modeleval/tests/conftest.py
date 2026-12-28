from __future__ import annotations

import copy
from pathlib import Path

import pytest

TOOL_ROOT = Path(__file__).resolve().parents[1]
FIXTURES = TOOL_ROOT / "fixtures"


@pytest.fixture
def fixtures_dir() -> Path:
    return FIXTURES


def _candidate(model: str, **over):
    c = {
        "model": model,
        "family": "test",
        "n_items": 40,
        "seeds": 2,
        "win_rate": 0.55,
        "spend_usd": 3.2,
        "cost_per_1k_usd": 80.0,
        "floor_pass": True,
        "verdict": "hold",
        "metrics": {"review_catch": 0.9},
    }
    c.update(over)
    return c


@pytest.fixture
def valid_packet() -> dict:
    return copy.deepcopy(
        {
            "schema": "model-eval.v1",
            "run_id": "me-20260923T120000Z-orch-smoke",
            "kind": "orchestration_bakeoff",
            "opened_by": "manual",
            "started_at": "2026-09-23T12:00:00Z",
            "proxy_image_digest": "unknown",
            "eval_key_alias": "eval-me-20260923T120000Z-orch-smoke",
            "rank_policy": "value_above_floor",
            "floor": [
                {"metric": "tools_pass", "op": ">=", "value": 1.0},
                {
                    "metric": "review_catch",
                    "op": ">=",
                    "value": 0.85,
                    "applies_to": "pm-review",
                },
            ],
            "task_set_id": "orch-decide@abc123def456",
            "split": "decide",
            "judge": {
                "model": "judge",
                "model_id": "vendor/judge-2026-01",
                "calibration": {
                    "control_set_id": "human-40@0001",
                    "n_pairs": 40,
                    "agreement": 0.88,
                    "author_class": "human",
                },
            },
            "roles": [
                {
                    "alias": "pm-review",
                    "incumbent": "incumbent-model",
                    "candidates": [
                        _candidate("incumbent-model", win_rate=0.5),
                        _candidate(
                            "challenger-a",
                            win_rate=0.62,
                            spend_usd=2.9,
                            verdict="replace_quality",
                        ),
                    ],
                }
            ],
            "disqualified": [],
            "recommendation": "pr",
            "pr_url": "https://github.com/example/fleet/pull/1",
        }
    )
