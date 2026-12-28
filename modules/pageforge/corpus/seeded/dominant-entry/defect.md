# dominant-entry — seeded defect (spec-level, declared usable area)

## Declared usable area (checker contract)

Usable page area is the interior within the 15 mm margins with chrome
excluded: 180 x 267 mm = 48060 mm^2 per page, so the entry clause's 25%
bar is 12015 mm^2. This is checker-contract arithmetic, not a spec
field, so it is declared here.

## What the fixture carries

Page 1 declares four equal content regions (85 x 42.333 mm = 3598.3
mm^2 each) and no `entry` region. The largest region is equal to the
next largest, so the 1.5x clause fails, and no declared entry region
covers 25% of usable area, so the entry clause fails. The
`dominant-entry` row fails — the "absent dominant entry" fixture from
PRD 6.4. Exactly one defect: the four regions are grid-aligned, pairwise
non-overlapping, and no row of three near-equal regions shares a top or
left edge (two per row, two per column), so no other machine row fires.

This is arithmetic on the declared boxes, enforced in
`tests/test_corpus.py`.

## Fixed counterpart

`fixed.json`: page 1 restored to a dominant composition — the `hero`
entry region (85 x 84.667 mm = 7196.7 mm^2) is at least 1.5x the next
largest region (3598.3 mm^2). The `dominant-entry` row must pass on it.
Whether a page *reads* as having one entry point stays a vision-row
question (rubric `hierarchy`); the machine row only measures the
declared areas.
