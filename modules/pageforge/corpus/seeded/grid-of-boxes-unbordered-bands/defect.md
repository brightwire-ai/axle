# grid-of-boxes, stacked equal bands — seeded defect (spec-level + render declaration)

## What the render must exhibit

The render composes `band-a`, `band-b` and `band-c` as plain unbordered
stacked bands: no card borders, no separating rules, no background
fills, no `kind: card`. The page must still fail `grid-of-boxes`: three
regions of equal width (180 mm) and height (42.333 mm) share a common
left edge (x = 15 mm, within 4 pt) — three near-equal regions in a
column. A checker that only fires on visible card boxes is a false
negative here.

The declared template grid on page 2 is the two-column base (edges 15,
100, 110, 195) with the 4 pt lattice; every band edge sits on it.
Exactly one defect: the bands are grid-aligned, non-overlapping
(edge-touching at most), and the `lead` entry region keeps page 2
dominant (15240 mm^2 >= 1.5 x 7560 mm^2), so no other machine row fires.

## Fixed counterpart

`fixed.json`: `band-c` thinned to 21.167 mm — still a plain unbordered
band — so only two near-equal bands stack. The `grid-of-boxes` row must
pass on it.

The near-equal arithmetic on the declared boxes is enforced in
`tests/test_corpus.py`.
