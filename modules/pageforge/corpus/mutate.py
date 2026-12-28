"""Deterministic mutation generators for the defect corpus (PRD 6.4, C07).

Four mutation recipes, each generated from the fixed GOLDEN spec below —
generated output, not hand copies. Every generator is a pure function
returning bytes: calling it twice yields identical bytes (enforced in
tests/test_corpus.py), so the corpus is reproducible without committing
generated artifacts.

Recipes and intended fail ids (PRD 6.4):

- copy +20%              -> overflow      (spec JSON; support copy grown
                                           by exactly one fifth)
- edge reversed vs       -> arrow-direction (edges.json payload in the
  declared topology                        C05 shape; the hub -> audit
                                           drawing points backwards
                                           while from/to stay declared)
- region nudged 6pt      -> alignment     (spec JSON; the support region
                                           moved 6 pt off the grid)
- gold-on-light swap     -> contrast-tokens (render-override declaration;
                                           the spec schema forbids colors,
                                           so the mutation is emitted as
                                           the template-level override the
                                           render must apply)

The GOLDEN's support copy is written to sit near its region's measured
capacity (85 x 42.333 mm at the theme body size), so +20% must overflow;
the measurement itself is the C06 checker's job. Nothing in this module
renders or checks a PDF. Stdlib only.
"""

from __future__ import annotations

import json
import math

SPEC_VERSION = "collateral-spec.v1"

# 6 pt in mm (25.4 / 72 * 6), the PRD's nudge distance.
NUDGE_MM = 2.117

GOLDEN = {
    "spec": SPEC_VERSION,
    "asset": "brochure",
    "template": "brochure/spread",
    "template_version": "corpus-1",
    "pages": 2,
    "regions": [
        {
            "id": "hero",
            "kind": "entry",
            "box": {"x": 15, "y": 63.5, "w": 85, "h": 84.667, "page": 1},
            "text": "One control plane for every spoke",
            "placeholder": True,
        },
        {
            "id": "support",
            "kind": "support",
            "box": {"x": 15, "y": 169.333, "w": 85, "h": 42.333, "page": 1},
            "text": (
                "Brightwire runs each spoke with the same audited controls. "
                "The operator path is short: a request arrives, the gateway "
                "checks it against the spoke policy, the runner executes it "
                "inside the tenant boundary, and the record lands in the hub "
                "ledger within seconds. Every step is signed, every approval "
                "keeps its reason, and every render of a customer-facing "
                "asset is measured by the geometry gate before a person is "
                "asked to look at it."
            ),
            "placeholder": True,
        },
        {
            "id": "flow",
            "kind": "diagram",
            "box": {"x": 15, "y": 63.5, "w": 180, "h": 127.0, "page": 2},
            "text": "",
            "placeholder": True,
        },
        {
            "id": "ask",
            "kind": "cta",
            "box": {"x": 15, "y": 232.833, "w": 180, "h": 21.167, "page": 2},
            "text": "Book the walkthrough",
            "placeholder": True,
        },
    ],
    "diagram": {
        "nodes": ["spoke", "hub", "audit"],
        "edges": [
            {"from": "spoke", "to": "hub", "label": "renders via"},
            {"from": "hub", "to": "audit", "label": "audited by"},
        ],
    },
}

# Bake geometry (pt) for the golden topology, in the C05 edges.json shape
# (modules/pageforge/diagram/bake.py). The hub -> audit entry is the one
# the reversal mutation targets.
_NODE_RECTS = {
    "spoke": {"x": 0.0, "y": 0.0, "w": 88.0, "h": 67.0},
    "hub": {"x": 0.0, "y": 188.0, "w": 176.0, "h": 67.0},
    "audit": {"x": 250.0, "y": 188.0, "w": 120.0, "h": 67.0},
}

_GROWTH_FILLER = " Signed, reasoned, and recorded."


def _dumps(obj):
    """The one serialization used everywhere: canonical and deterministic."""
    return (json.dumps(obj, indent=2, sort_keys=True) + "\n").encode("utf-8")


def _golden_copy():
    return json.loads(json.dumps(GOLDEN))


def _edge(src, dst, tail, tip, arrowhead):
    return {
        "from": src,
        "to": dst,
        "tip": tip,
        "tail": tail,
        "path_end": tip,
        "from_rect": dict(_NODE_RECTS[src]),
        "to_rect": dict(_NODE_RECTS[dst]),
        "arrowhead": arrowhead,
    }


def golden_spec_bytes():
    """The fixed golden spec, serialized."""
    return _dumps(GOLDEN)


def golden_edges_bytes():
    """The correct edges.json payload for the golden topology."""
    payload = [
        _edge(
            "spoke",
            "hub",
            [44.0, 67.0],
            [88.0, 188.0],
            [[88.0, 188.0], [83.6, 183.2], [88.3, 181.5]],
        ),
        _edge(
            "hub",
            "audit",
            [176.0, 221.5],
            [250.0, 221.5],
            [[250.0, 221.5], [244.0, 218.5], [244.0, 224.5]],
        ),
    ]
    return _dumps(payload)


def mutate_copy_growth():
    """Copy +20%: the golden support text grown by exactly one fifth.

    The length grows by ceil(len / 5) characters — exactly +20% when the
    length divides by 5, one character more otherwise. Copy-only, so the
    C03 structure hash is unchanged; the longer copy must overflow the
    support region's box (intended fail id: overflow).
    """
    spec = _golden_copy()
    for region in spec["regions"]:
        if region["id"] == "support":
            text = region["text"]
            target = len(text) + math.ceil(len(text) / 5)
            grown = text
            while len(grown) < target:
                grown += _GROWTH_FILLER
            region["text"] = grown[:target]
    return _dumps(spec)


def mutate_edge_reversal():
    """Edge reversed relative to declared topology.

    The hub -> audit entry keeps its declared from/to but the drawing is
    reversed: tip on the hub boundary, tail on the audit boundary. All
    three arrow-direction conditions fail for that edge (intended fail
    id: arrow-direction); the spoke -> hub entry stays correct.
    """
    payload = json.loads(golden_edges_bytes())
    entry = payload[1]
    assert (entry["from"], entry["to"]) == ("hub", "audit")
    entry["tip"] = [176.0, 221.5]
    entry["tail"] = [250.0, 221.5]
    entry["path_end"] = [176.0, 221.5]
    entry["arrowhead"] = [[176.0, 221.5], [182.0, 218.5], [182.0, 224.5]]
    return _dumps(payload)


def mutate_region_nudge():
    """Region nudged 6 pt: the golden support region moved off the grid.

    y shifts by NUDGE_MM (6 pt), so the region's top and bottom edges sit
    2 pt from the nearest 4 pt lattice line, beyond the 0.75 pt alignment
    tolerance (intended fail id: alignment). A declared-box change, so
    the C03 structure hash changes.
    """
    spec = _golden_copy()
    for region in spec["regions"]:
        if region["id"] == "support":
            region["box"]["y"] = round(region["box"]["y"] + NUDGE_MM, 3)
    return _dumps(spec)


def mutate_contrast_swap():
    """Gold-on-light swap, as a render-override declaration.

    collateral-spec.v1 has no color fields (the validator rejects them),
    so this mutation is emitted as the template-level override the render
    must apply: the hero headline in gold on the light paper field, a
    forbidden Brightwire pair (intended fail id: contrast-tokens).
    """
    return _dumps(
        {
            "mutation": "gold-on-light-swap",
            "base": "mutate.GOLDEN",
            "region": "hero",
            "render_overrides": {"text_color": "gold", "background": "paper"},
            "intended_fail_id": "contrast-tokens",
            "reason": (
                "gold on a light field is a forbidden Brightwire pair "
                "(BRAND.md hard rule; PRD 6.1 contrast-tokens)"
            ),
        }
    )


MUTATIONS = {
    "copy-growth": mutate_copy_growth,
    "edge-reversal": mutate_edge_reversal,
    "region-nudge": mutate_region_nudge,
    "contrast-swap": mutate_contrast_swap,
}

INTENDED_FAIL_IDS = {
    "copy-growth": "overflow",
    "edge-reversal": "arrow-direction",
    "region-nudge": "alignment",
    "contrast-swap": "contrast-tokens",
}
