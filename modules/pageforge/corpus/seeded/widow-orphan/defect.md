# widow-orphan — seeded defect (render-level)

## What the render must exhibit

The `support` copy carries a heading ("Records and receipts") followed
by one paragraph. The defective render — a template that bypasses
Typst's native widow/orphan handling with `place`, the exact class this
check exists to catch — strands the heading as the last block on page 1
while the paragraph's first line starts page 2. The line metadata
(page, y, paragraph id, role) must show: role `heading`, page 1, lowest
y on that page, with its following block on page 2. The `widow-orphan`
row fails on the heading-strand clause. Exactly one defect: no
paragraph places exactly one line on a page anywhere else.

## Why the spec alone cannot carry it

Pagination is a render fact. The spec declares a box and copy; where
lines break, and which block lands last on a page, exists only in the
rendered line metadata. Typst already avoids a single leftover line and
makes headings sticky, so the spec cannot be written to exhibit this —
only a template that bypasses those protections can.

## Fixed counterpart

See `fixed.md`: the heading and at least two lines of its paragraph on
the same page, and no paragraph with exactly one line on either page.
