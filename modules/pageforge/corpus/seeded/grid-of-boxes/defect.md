# grid-of-boxes — seeded defect (spec-level, declared-grid)

## Declared template grid (template code, not spec fields)

This fixture family renders against a three-column template variant on
page 2: columns bounded by x = 15, 71.444, 76.75, 133.194, 138.5 and
195 mm (two 5.306 mm gutters), plus the 4 pt lattice (1.411 mm) on both
axes. Page 1 keeps the two-column grid (edges 15, 100, 110, 195).

## What the fixture carries

Page 2 declares three content regions — `col-a`, `col-b`, `col-c` — of
identical width (56.444 mm) and height (42.333 mm), sharing a common
top edge (y = 63.5 mm, within 4 pt). Three near-equal regions share a
row, so the `grid-of-boxes` row fails — regardless of `kind: card`,
which is exactly the point of the check: no region here is a card kind
and the schema has no card concept at all. Exactly one defect: the
regions are also grid-aligned, non-overlapping, and page 2 keeps a
dominant region (the ask band is the largest by area), so no other
machine row fires.

This is arithmetic on the declared boxes, enforced in
`tests/test_corpus.py`.

## Fixed counterpart

`fixed.json`: `col-c` deepened to 105.833 mm so only two near-equal
regions share the row. The `grid-of-boxes` row must pass on it.
