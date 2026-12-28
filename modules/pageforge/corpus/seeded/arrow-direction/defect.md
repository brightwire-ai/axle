# arrow-direction — seeded defect (bake-sidecar-level)

## What the fixture carries

`spec.json` declares the topology: `spoke -> hub` ("renders via") and
`hub -> audit` ("audited by"). `edges.json` is the bake-step sidecar in
the C05 shape (`modules/pageforge/diagram/bake.py`). In the defective
sidecar the `hub -> audit` entry keeps its declared endpoints but the
drawing is reversed: the tail sits on the audit boundary and the tip on
the hub boundary, so the arrow points from audit back toward hub. All
three section 5.2 step 5 conditions fail for that edge (tip 74 pt from
the target boundary, last segment against the source-to-target axis, tip
closer to the source center). The `spoke -> hub` entry is correct, so
exactly one edge is defective — the drawing contradicts the declared
topology and nothing else is wrong.

This is provable today: `arrow_check.check` fails the `hub->audit` row
of `edges.json` and passes every row of `edges-fixed.json`
(enforced in `tests/test_corpus.py`).

## Why the spec alone cannot carry it

The spec declares topology only. Direction fidelity is a property of the
drawing, measured from the baked edge geometry; a spec cannot say which
way an arrow points. A reversed drawing relative to its source cannot
pass (PRD 6.1 `arrow-direction`); a backwards edge in the source itself
remains a human wireframe-review question.

## Fixed counterpart

`edges-fixed.json`: the same payload with the `hub -> audit` geometry
drawn in the declared direction. `arrow-direction` must pass on it.
