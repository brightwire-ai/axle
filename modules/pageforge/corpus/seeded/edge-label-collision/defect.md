# edge-label-collision — seeded defect (bake-sidecar-level)

## What the fixture carries

`spec.json` declares the topology spoke -> hub ("renders via"),
hub -> audit ("audited by") and spoke -> audit ("reports to").
`edges.json` is the bake-step sidecar in the C05 shape. In the defective
sidecar the hub node sits in the corridor between spoke and audit, and
the spoke -> audit edge is drawn straight through it: the tail-to-tip
segment (88, 33.5) to (250, 33.5) crosses the hub rectangle
(x 110-190, y 10-50). `hub` is a non-endpoint of that edge, so the
`edge-label-collision` row fails on the through-node clause. Exactly one
defect: every edge passes `arrow-direction` (tips on target boundaries,
segments along the source-to-target axis), and no edge crosses any other
non-endpoint node.

This is provable today: segment-rectangle arithmetic on the sidecar
geometry is enforced in `tests/test_corpus.py`, alongside
`arrow_check.check` passing every row.

## Why the spec alone cannot carry it

The spec declares topology only. Whether a drawn edge crosses a node is
a property of the baked stroke geometry; the spec's region and node
declarations cannot express it. Label-versus-label and label-versus-
node-border ink aspects of this row arrive with the checker's label
geometry (C05 label contract); this fixture seeds the through-node
clause, which the sidecar already carries.

## Fixed counterpart

`edges-fixed.json`: the same topology with the hub placed below the
spoke-audit corridor (y 80-120) and its two edges re-routed to its
boundary; the spoke -> audit segment now clears every non-endpoint node.
The `edge-label-collision` row must pass on it.
