# contrast-tokens — seeded defect (render-level)

## What the render must exhibit

The defective render of `spec.json` sets the `hero` headline in gold on
the light paper field. Gold on a light field is a forbidden Brightwire
pair (BRAND.md hard rule "no gold text on light", PRD 6.1), and the pair
also misses the required ratio for large text (3:1, WCAG 2.2), so the
`contrast-tokens` row fails on the brand-kit forbidden-pair list and on
the ratio. Exactly one defect: only the `hero` pair changes; body and
ask keep their passing ink-on-paper pairs.

## Why the spec alone cannot carry it

The spec schema forbids color entirely — the C03 validator rejects hex
colors and arbitrary styling in text, and no region key carries a token.
Color pairs are brand-kit and template-level facts, measurable on the
rendered page.

## Fixed counterpart

See `fixed.md`: the same spec with the `hero` headline in ink on paper.
