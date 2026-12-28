# alignment — seeded defect (template-grid-level)

## Declared template grid (template code, not spec fields)

This fixture family renders against a template variant whose grid is:
column edges at x = 15, 100, 110 and 195 mm, and a 4 pt lattice
(1.411 mm) on both axes anchored at the page origin. No region carries
an `align: free` tag — and a free tag would be template code, not a spec
field (PRD 6.1).

## What the fixture carries

Every region edge in both specs sits on a grid line except one: in the
defective spec the `support` region is nudged 6 pt (2.117 mm) down from
its grid position. Its top edge sits at 426.0 pt and its bottom edge at
546.0 pt — each 2.0 pt from the nearest 4 pt lattice line (424 pt and
544/548 pt), beyond the 0.75 pt tolerance, so the `alignment` row fails
for that region. Its top also no longer shares the hero's bottom grid
line (420 pt). Exactly one region is off-grid; the fixed counterpart has
every edge on a grid line (top 420 pt, bottom 540 pt).

This is arithmetic on declared boxes and the declared grid, enforced in
`tests/test_corpus.py`.

## Why the spec alone cannot carry it

The grid is template code. The spec declares boxes in mm; whether an
edge is on-grid depends on the template's column edges and lattice,
which no spec field expresses.

## Fixed counterpart

`fixed.json`: `support` restored to y = 148.167 mm (420 pt). The
`alignment` row must pass on it.
