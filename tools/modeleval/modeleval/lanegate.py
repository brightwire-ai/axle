"""Coding lane decisions (plan Section 4.5): the legacy lane gate with equal-N enforced.

Legacy rule (`coding-bench-practices.md`, `metrics.decide_lanes_from_tiered`): keep a premium lane only
when premium beats budget on the hard tier by at least 5 points of pass rate, or premium's fail-cost is
at most 0.8x budget's. Kept as-is. What changes: both lanes must be measured on the same task set,
the same seeds and the same N, otherwise the answer is `insufficient_evidence`, never a pin. The
2026-08-16 legacy freeze compared 25 July tasks against 10 September tasks; this module refuses that.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

__all__ = [
    "LaneStats",
    "LaneDecision",
    "keep_two_lanes",
    "pick_budget",
    "pick_premium",
    "FLOORS",
]

FLOORS = {
    "budget_pass_rate_l1": 0.80,
    "premium_pass_rate_hard": 0.70,
    "max_error_rate": 0.05,
    "max_scope_violation_rate": 0.0,
    "premium_pass_gap": 5.0,  # points
    "fail_cost_ratio": 0.8,
}


@dataclass(frozen=True)
class LaneStats:
    model: str
    task_set_id: str
    n_tasks: int
    seeds: int
    pass_rate_l1: float | None = None
    pass_rate_hard: float | None = None  # l2 + l3
    spend_usd: float = 0.0
    fail_cost_usd: float | None = None  # spend on failed attempts per task
    error_rate: float = 0.0
    scope_violation_rate: float = 0.0
    provider_serving: bool = True
    family: str = ""

    @property
    def passes_hard(self) -> float:
        return (self.pass_rate_hard or 0.0) * self.n_tasks * self.seeds

    @property
    def pass_per_usd(self) -> float:
        if self.spend_usd <= 0:
            return 0.0
        return self.passes_hard / self.spend_usd


@dataclass
class LaneDecision:
    recommendation: str  # keep_two_lanes | single_coding_lane | insufficient_evidence
    reason: str
    premium_pass_gap: float | None = None
    fail_cost_ratio: float | None = None
    detail: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        d = {"recommendation": self.recommendation, "reason": self.reason}
        if self.premium_pass_gap is not None:
            d["premium_pass_gap"] = round(self.premium_pass_gap, 2)
        d["fail_cost_ratio"] = (
            None if self.fail_cost_ratio is None else round(self.fail_cost_ratio, 3)
        )
        return d


def _equal_n_problems(a: LaneStats, b: LaneStats) -> list[str]:
    p = []
    if a.task_set_id != b.task_set_id:
        p.append(f"different task sets ({a.task_set_id} vs {b.task_set_id})")
    if a.n_tasks != b.n_tasks:
        p.append(f"unequal N ({a.n_tasks} vs {b.n_tasks})")
    if a.seeds != b.seeds:
        p.append(f"unequal seeds ({a.seeds} vs {b.seeds})")
    return p


def keep_two_lanes(
    budget: LaneStats,
    premium: LaneStats,
    *,
    min_gap: float = FLOORS["premium_pass_gap"],
    fail_cost_ratio: float = FLOORS["fail_cost_ratio"],
) -> LaneDecision:
    problems = _equal_n_problems(budget, premium)
    if problems:
        return LaneDecision(
            "insufficient_evidence",
            "; ".join(problems) + "; equal-N, same task set and seeds required",
        )
    if budget.pass_rate_hard is None or premium.pass_rate_hard is None:
        return LaneDecision(
            "insufficient_evidence", "no hard-tier (l2/l3) pass rate for both lanes"
        )
    gap = (premium.pass_rate_hard - budget.pass_rate_hard) * 100.0
    ratio = None
    if (
        budget.fail_cost_usd
        and premium.fail_cost_usd is not None
        and budget.fail_cost_usd > 0
    ):
        ratio = premium.fail_cost_usd / budget.fail_cost_usd
    reasons = []
    if gap >= min_gap:
        reasons.append(f"premium +{gap:.1f} pts on l2/l3 (>= {min_gap:.0f})")
    if ratio is not None and ratio <= fail_cost_ratio:
        reasons.append(f"premium fail_cost {ratio:.2f}x budget (<= {fail_cost_ratio})")
    if reasons:
        return LaneDecision("keep_two_lanes", "; ".join(reasons), gap, ratio)
    return LaneDecision(
        "single_coding_lane",
        f"no material premium win: gap {gap:+.1f} pts, fail_cost ratio {('n/a' if ratio is None else f'{ratio:.2f}x')}; point both aliases at the budget winner",
        gap,
        ratio,
    )


def _floor_ok(s: LaneStats, floors: Mapping[str, float]) -> bool:
    return (
        s.provider_serving
        and s.spend_usd > 0
        and s.error_rate <= floors["max_error_rate"]
        and s.scope_violation_rate <= floors["max_scope_violation_rate"]
    )


def pick_budget(
    candidates: Sequence[LaneStats], floors: Mapping[str, float] = FLOORS
) -> LaneStats | None:
    """Cheapest model with l1 pass rate at or above the floor (ties: higher pass rate)."""
    ok = [
        c
        for c in candidates
        if _floor_ok(c, floors)
        and c.pass_rate_l1 is not None
        and c.pass_rate_l1 >= floors["budget_pass_rate_l1"]
    ]
    if not ok:
        return None
    return sorted(ok, key=lambda c: (c.spend_usd, -(c.pass_rate_l1 or 0)))[0]


def pick_premium(
    candidates: Sequence[LaneStats], floors: Mapping[str, float] = FLOORS
) -> LaneStats | None:
    """Highest passes per USD with hard-tier pass rate at or above the floor (ties: higher pass rate)."""
    ok = [
        c
        for c in candidates
        if _floor_ok(c, floors)
        and c.pass_rate_hard is not None
        and c.pass_rate_hard >= floors["premium_pass_rate_hard"]
    ]
    if not ok:
        return None
    return sorted(ok, key=lambda c: (-c.pass_per_usd, -(c.pass_rate_hard or 0)))[0]
