"""Corpus reject filters and the lane gate (ME04 acceptance 3: the legacy verdicts reproduce)."""

from __future__ import annotations

from modeleval.corpus import (
    component_of,
    is_doc_path,
    is_test_path,
    reject_reasons,
    should_keep,
    summarize,
)
from modeleval.lanegate import (
    FLOORS,
    LaneStats,
    keep_two_lanes,
    pick_budget,
    pick_premium,
)

# Shapes taken from September 2026 axle PRs (file lists only).
PR_SIDECAR = {
    "author": "your-org-agent[bot]",
    "merged": True,
    "files": [
        {"path": "charts/axle-spoke/values.yaml", "additions": 3, "deletions": 1},
        {"path": "services/sidecar/README.md", "additions": 20, "deletions": 2},
        {"path": "services/sidecar/package.json", "additions": 1, "deletions": 1},
        {"path": "services/sidecar/src/backup.js", "additions": 180, "deletions": 15},
        {"path": "services/sidecar/src/config.js", "additions": 12, "deletions": 2},
        {"path": "services/sidecar/src/gcp.js", "additions": 90, "deletions": 4},
        {
            "path": "services/sidecar/test/backup.test.js",
            "additions": 150,
            "deletions": 2,
        },
        {
            "path": "services/sidecar/test/config.test.js",
            "additions": 40,
            "deletions": 0,
        },
    ],
}
PR_CHART = {
    "author": "your-org-agent[bot]",
    "merged": True,
    "files": [
        {
            "path": "charts/axle-spoke/templates/configmaps.yaml",
            "additions": 8,
            "deletions": 0,
        },
        {
            "path": "charts/axle-spoke/tests/test_trusted_proxies.sh",
            "additions": 30,
            "deletions": 0,
        },
        {
            "path": "charts/axle-spoke/values.schema.json",
            "additions": 10,
            "deletions": 0,
        },
        {"path": "charts/axle-spoke/values.yaml", "additions": 5, "deletions": 0},
    ],
}


def test_path_classifiers():
    assert is_test_path("services/sidecar/test/backup.test.js")
    assert is_test_path("charts/axle-spoke/tests/test_x.sh")
    assert is_test_path("services/rag-api/tests/test_api.py")
    assert not is_test_path("services/sidecar/src/backup.js")
    assert is_doc_path("docs/plan/x.md") and is_doc_path("services/sidecar/README.md")
    assert not is_doc_path("services/sidecar/src/backup.js")
    assert component_of("services/sidecar/src/backup.js") == "services/sidecar"
    assert component_of("charts/axle-spoke/values.yaml") == "charts/axle-spoke"
    assert component_of("README.md") is None


def test_real_shapes_are_kept():
    assert reject_reasons(PR_SIDECAR) == []
    assert reject_reasons(PR_CHART) == []
    assert should_keep(PR_SIDECAR)


def test_multi_component_is_rejected():
    pr = {
        "author": "x",
        "merged": True,
        "files": PR_SIDECAR["files"]
        + [{"path": "services/control-api/src/app.js", "additions": 5, "deletions": 1}],
    }
    assert any(r.startswith("multi_component:") for r in reject_reasons(pr))
    assert should_keep(pr, max_components=3)


def test_no_tests_docs_only_too_large_automation():
    assert "no_tests" in reject_reasons(
        {"author": "x", "merged": True, "files": ["services/a/src/x.js"]}
    )
    assert "docs_or_tests_only" in reject_reasons(
        {
            "author": "x",
            "merged": True,
            "files": ["docs/a.md", "services/a/test/x.test.js"],
        }
    )
    big = {
        "author": "x",
        "merged": True,
        "files": [
            {"path": "services/a/src/x.js", "additions": 500, "deletions": 0},
            {"path": "services/a/test/x.test.js", "additions": 1, "deletions": 0},
        ],
    }
    assert any(r.startswith("too_large:") for r in reject_reasons(big))
    assert "automation_author" in reject_reasons(
        {
            "author": "dependabot[bot]",
            "merged": True,
            "files": ["services/a/src/x.js", "services/a/test/x.test.js"],
        }
    )
    assert "not_merged" in reject_reasons(
        {
            "author": "x",
            "merged": False,
            "files": ["services/a/test/x.test.js", "services/a/src/y.js"],
        }
    )
    assert reject_reasons({"author": "x", "merged": True, "files": []}) == ["no_files"]


def test_values_only_fleet_style_change():
    pr = {
        "author": "x",
        "merged": True,
        "files": ["tenants/a/values.yaml", "tenants/a/tests/test_values.sh"],
    }
    assert "values_only" in reject_reasons(pr)


def test_summarize_counts_reasons():
    s = summarize(
        [
            PR_SIDECAR,
            PR_CHART,
            {"author": "x", "merged": True, "files": ["services/a/src/x.js"]},
        ]
    )
    assert s["total"] == 3 and s["kept"] == 2 and s["no_tests"] == 1


# ---- lane gate ----------------------------------------------------------------------------------


def _lane(model, **kw):
    base = dict(
        model=model,
        task_set_id="code-decide@abc",
        n_tasks=30,
        seeds=3,
        pass_rate_l1=0.9,
        pass_rate_hard=0.5,
        spend_usd=20.0,
        fail_cost_usd=0.10,
        error_rate=0.0,
        scope_violation_rate=0.0,
    )
    base.update(kw)
    return LaneStats(**base)


def test_legacy_2026_09_13_numbers_keep_two_lanes():
    """Flagship L3 wave 2026-09-13: premium 50.2 vs budget 11.7 on the hard tier -> material win."""
    d = keep_two_lanes(
        _lane("budget-model", pass_rate_hard=0.117),
        _lane("premium-model", pass_rate_hard=0.502),
    )
    assert d.recommendation == "keep_two_lanes"
    assert round(d.premium_pass_gap, 1) == 38.5


def test_legacy_l2_saturation_collapses():
    """L2 saturation (2026-07-21): both at 93.7, fail-cost not materially lower -> single lane."""
    d = keep_two_lanes(
        _lane("b", pass_rate_hard=0.937, fail_cost_usd=0.10),
        _lane("p", pass_rate_hard=0.937, fail_cost_usd=0.09),
    )
    assert d.recommendation == "single_coding_lane"
    assert d.to_dict()["fail_cost_ratio"] == 0.9


def test_fail_cost_route():
    d = keep_two_lanes(
        _lane("b", pass_rate_hard=0.60, fail_cost_usd=0.20),
        _lane("p", pass_rate_hard=0.62, fail_cost_usd=0.15),
    )
    assert d.recommendation == "keep_two_lanes" and "fail_cost" in d.reason


def test_unequal_evidence_is_never_a_pin():
    """The 2026-08-16 legacy freeze: 25 July tasks vs 10 September tasks. Refused."""
    d = keep_two_lanes(
        _lane("b", n_tasks=25, task_set_id="july@1"),
        _lane("p", n_tasks=10, task_set_id="sept@2", pass_rate_hard=0.9),
    )
    assert d.recommendation == "insufficient_evidence"
    assert "unequal N" in d.reason and "different task sets" in d.reason
    d2 = keep_two_lanes(_lane("b", seeds=1), _lane("p", seeds=3, pass_rate_hard=0.9))
    assert d2.recommendation == "insufficient_evidence"


def test_missing_hard_tier_is_insufficient():
    assert (
        keep_two_lanes(_lane("b", pass_rate_hard=None), _lane("p")).recommendation
        == "insufficient_evidence"
    )


def test_pick_budget_cheapest_above_floor():
    cands = [
        _lane("cheap-but-weak", pass_rate_l1=0.70, spend_usd=2.0),
        _lane("cheap-ok", pass_rate_l1=0.82, spend_usd=3.0),
        _lane("strong-pricey", pass_rate_l1=0.99, spend_usd=30.0),
        _lane("no-spend", pass_rate_l1=0.99, spend_usd=0.0),
        _lane(
            "provider-down", pass_rate_l1=0.99, spend_usd=1.0, provider_serving=False
        ),
        _lane(
            "scope-breaker", pass_rate_l1=0.99, spend_usd=1.0, scope_violation_rate=0.02
        ),
    ]
    assert pick_budget(cands).model == "cheap-ok"
    assert pick_budget([cands[0]]) is None


def test_pick_premium_best_pass_per_usd_above_floor():
    cands = [
        _lane("a", pass_rate_hard=0.75, spend_usd=10.0),  # 67.5 passes / 10 = 6.75
        _lane("b", pass_rate_hard=0.90, spend_usd=30.0),  # 81 / 30 = 2.7
        _lane("c", pass_rate_hard=0.65, spend_usd=1.0),  # below floor
        _lane("d", pass_rate_hard=0.80, spend_usd=10.0, error_rate=0.10),  # error floor
    ]
    assert pick_premium(cands).model == "a"
    assert FLOORS["premium_pass_rate_hard"] == 0.70
