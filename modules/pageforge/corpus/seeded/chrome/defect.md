# chrome — seeded defect (render-level)

## Declared chrome (template code)

The template declares a running head and a folio on both pages of the
spread, in one consistent treatment. Neither declaration is a spec
field; chrome is template code (PRD 6.1).

## What the render must exhibit

The defective render of `spec.json` omits the folio on page 2 while the
running head is present on both pages: declared chrome is missing where
it is declared, so the `chrome` row fails. Exactly one defect — page 1
carries the full declared chrome and the treatment is otherwise
consistent.

## Why the spec alone cannot carry it

The spec has no chrome fields. Whether a running head or folio is
painted is a PDF ink and template fact.

## Fixed counterpart

See `fixed.md`: running head and folio present on both pages, one
consistent treatment, no stray or dead header.
