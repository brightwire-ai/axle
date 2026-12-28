#!/usr/bin/env python3
"""Resolve topology/recipe → default lanes, context_profile hints, dispatch order.

Does NOT spawn agents. Pure policy for orchestrators / briefs.

  python3 route_topology.py --topology T3_map_reduce_verify
  python3 route_topology.py --recipe R_incident --critical-path "detect,diagnose-join,fix"
  python3 route_topology.py --topology T7_implement_verify --cards impl.md,verify.md

Output JSON:
  topology, recipe, width_budget_default, nodes[], dispatch_order[], notes[]
"""

from __future__ import annotations

import argparse
import json
import sys
from typing import Any

# Defaults: lane + context_profile recommendation (not a matrix flip).
# budget simple is OPT-IN until real-card bakeoff + admin sign-off.
NODE_DEFAULTS: dict[str, dict[str, Any]] = {
    "T0_single": {
        "width_budget_default": 1,
        "nodes": [
            {
                "role": "implementer",
                "lane": "budget",
                "context_profile": "full",
                "model_hint": "coding_budget_or_session",
            }
        ],
    },
    "T1_pipeline": {
        "width_budget_default": 1,
        "nodes": [
            {
                "role": "stage",
                "lane": "budget",
                "context_profile": "full",
                "note": "escalate stage to premium if load-bearing",
            }
        ],
    },
    "T2_fork_join": {
        "width_budget_default": 4,
        "nodes": [
            {
                "role": "worker",
                "lane": "budget",
                "context_profile": "simple",  # opt-in recommended for map workers
                "context_profile_required": False,
                "note": "partition briefs; join prefers code merge then optional LLM",
            },
            {
                "role": "join",
                "lane": "budget",
                "context_profile": "full",
                "prefer_code": True,
            },
        ],
    },
    "T3_map_reduce_verify": {
        "width_budget_default": 4,
        "nodes": [
            {
                "role": "map",
                "lane": "budget",
                "context_profile": "simple",
                "context_profile_required": False,
                "note": "opt-in simple; full if tool-discovery fails",
            },
            {
                "role": "reduce",
                "lane": "code",
                "context_profile": "n/a",
                "tool": "scripts/work_topology/reduce_findings.py",
                "prefer_code": True,
            },
            {
                "role": "verify",
                "lane": "premium",
                "context_profile": "simple",
                "objective": "kill_weak",
            },
            {"role": "synthesize", "lane": "premium", "context_profile": "full"},
        ],
    },
    "T4_escalation": {
        "width_budget_default": 1,
        "nodes": [
            {
                "role": "cheap",
                "lane": "auto_or_budget",
                "context_profile": "simple",
                "model_hint": "litellm/Auto or coding_budget",
            },
            {"role": "medium", "lane": "budget", "context_profile": "full"},
            {
                "role": "strong",
                "lane": "premium",
                "context_profile": "full",
                "or_human": True,
            },
        ],
        "note": "stop at first rung with sufficient evidence",
    },
    "T5_tournament": {
        "width_budget_default": 3,
        "nodes": [
            {"role": "candidate", "lane": "budget", "context_profile": "simple"},
            {
                "role": "judge",
                "lane": "premium",
                "context_profile": "full",
                "objective": "pick_and_reject",
            },
        ],
    },
    "T6_bounded_discovery": {
        "width_budget_default": 1,
        "nodes": [
            {
                "role": "search_loop",
                "lane": "budget",
                "context_profile": "simple",
                "stop_rules_required": [
                    "max_rounds",
                    "max_spend_usd",
                    "max_wall_min",
                    "no_new_streak",
                ],
            }
        ],
    },
    "T7_implement_verify": {
        "width_budget_default": 2,
        "nodes": [
            {
                "role": "implementer",
                "lane": "from_card",
                "context_profile": "full",
                "note": "lane:budget|premium on card",
            },
            {
                "role": "verifier",
                "lane": "premium_or_cross_vendor",
                "context_profile": "simple",
                "objective": "kill",
                "read_only": True,
            },
        ],
    },
    "T8_improve": {
        "width_budget_default": 1,
        "nodes": [
            {
                "role": "observe_propose",
                "lane": "pm_premium",
                "context_profile": "full",
            },
            {
                "role": "review",
                "lane": "pm_premium_adversarial",
                "context_profile": "full",
            },
        ],
    },
}

RECIPES: dict[str, list[str]] = {
    "R_research_pack": ["T3_map_reduce_verify", "T7_implement_verify"],
    "R_incident": ["T4_escalation", "T2_fork_join", "T1_pipeline"],
    "R_launch_content": ["T5_tournament", "T7_implement_verify"],
    "R_fleet_scan": ["T3_map_reduce_verify"],
    "R_premium_code": ["T7_implement_verify"],
    "R_domain_deck": ["T2_fork_join", "T1_pipeline"],
}


def parse_topologies(s: str) -> list[str]:
    parts = [
        p.strip() for p in s.replace("+", " ").replace(",", " ").split() if p.strip()
    ]
    return parts


def route(
    topologies: list[str],
    *,
    recipe: str | None = None,
    critical_path: list[str] | None = None,
    card_names: list[str] | None = None,
) -> dict[str, Any]:
    notes: list[str] = []
    if recipe:
        if recipe not in RECIPES:
            raise SystemExit(f"unknown recipe {recipe}; known={sorted(RECIPES)}")
        topologies = list(RECIPES[recipe])
        notes.append(f"expanded recipe {recipe} → {topologies}")

    unknown = [t for t in topologies if t not in NODE_DEFAULTS]
    if unknown:
        raise SystemExit(f"unknown topology ids: {unknown}")

    width = max(NODE_DEFAULTS[t]["width_budget_default"] for t in topologies)
    nodes_out: list[dict] = []
    for t in topologies:
        block = NODE_DEFAULTS[t]
        for n in block["nodes"]:
            nodes_out.append({"topology": t, **n})
        if block.get("note"):
            notes.append(f"{t}: {block['note']}")

    notes.append(
        "context_profile:simple is recommended for map/worker nodes but NOT fleet default; "
        "budget default remains full until ablation real-card gate + admin sign-off."
    )
    notes.append(
        "Dispatch critical_path cards first; parallelize only off-path independent workers."
    )

    # dispatch order
    # Critical path = ordered dependent chain (e.g. reduce → verify → synthesize).
    # Parallel feeders (map/workers) must run BEFORE the first path node, not after.
    def rank_name(name: str) -> tuple:
        n = name.lower()
        if any(x in n for x in ("epic", "plan")):
            return (0, n)
        if any(
            x in n
            for x in (
                "verify",
                "judge",
                "synth",
                "join",
                "reduce",
                "closeout",
                "done-gate",
            )
        ):
            return (2, n)
        return (1, n)  # workers / map / implement

    if critical_path and card_names:
        path = list(critical_path)
        path_set = set(path)
        feeders = sorted([c for c in card_names if c not in path_set], key=rank_name)
        dispatch_order = feeders + path
        seen: set[str] = set()
        ordered: list[str] = []
        for x in dispatch_order:
            if x not in seen:
                seen.add(x)
                ordered.append(x)
        dispatch_order = ordered
    elif critical_path:
        dispatch_order = list(critical_path)
    elif card_names:
        dispatch_order = sorted(card_names, key=rank_name)
    else:
        dispatch_order = [f"{n['topology']}:{n['role']}" for n in nodes_out]

    return {
        "recipe": recipe,
        "topologies": topologies,
        "width_budget_default": width,
        "nodes": nodes_out,
        "dispatch_order": dispatch_order,
        "notes": notes,
        "policy": {
            "budget_context_default": "full",
            "simple_opt_in": True,
            "reducer_code_required_for_T3": True,
            "verifier_must_have_kill_authority": True,
        },
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--topology", default="")
    ap.add_argument("--recipe")
    ap.add_argument("--critical-path", default="", help="comma-separated card names")
    ap.add_argument("--cards", default="", help="comma-separated all card names")
    args = ap.parse_args(argv)
    tops = parse_topologies(args.topology) if args.topology else []
    if not tops and not args.recipe:
        ap.error("need --topology and/or --recipe")
    cp = [x.strip() for x in args.critical_path.split(",") if x.strip()] or None
    cards = [x.strip() for x in args.cards.split(",") if x.strip()] or None
    out = route(tops, recipe=args.recipe, critical_path=cp, card_names=cards)
    sys.stdout.write(json.dumps(out, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
