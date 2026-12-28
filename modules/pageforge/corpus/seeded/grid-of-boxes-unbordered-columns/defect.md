# grid-of-boxes, unbordered equal columns — seeded defect (spec-level + render declaration)

## What the render must exhibit

The render composes the three page-2 columns as plain unbordered text
columns: no card border, no rule between them, no background fill, no
`kind: card` (the schema has no card kind at all). The page must still
fail `grid-of-boxes`, which is the point of this fixture: the check
fires on declared geometry — three regions of equal width (56.444 mm)
and height (42.333 mm) sharing a common top within 4 pt — and must not
lean on visible boxes. A checker that only fires when it can see three
cards drawn is a false negative on this fixture.

The declared template grid is the three-column variant described in
`seeded/grid-of-boxes/defect.md`. Exactly one defect: the columns are
grid-aligned, non-overlapping, and the ask band keeps page 2 dominant,
so no other machine row fires.

## Fixed counterpart

`fixed.json`: `col-c` deepened to 105.833 mm — plain columns, still
unbordered — so only two near-equal regions share the row. The
`grid-of-boxes` row must pass on it.

The near-equal arithmetic on the declared boxes is enforced in
`tests/test_corpus.py`.
