# pages — seeded defect (render-level)

## What the render must exhibit

The defective render of `spec.json` spills past the last declared region
on page 2 and produces a third page. `pdfinfo` reports `Pages: 3`, so the
`pages` row fails: the brochure template is 2 pages and `expected_pages`
is 2. Exactly one defect: regions are in their declared boxes and nothing
else is wrong.

## Why the spec alone cannot carry it

The schema pins the *intent* — the C03 validator rejects any spec with
`pages` other than 2 — so a third page cannot be expressed in spec text
at all. Page count is a fact of the rendered PDF.

## Fixed counterpart

See `fixed.md`: the same spec rendered in two pages.
