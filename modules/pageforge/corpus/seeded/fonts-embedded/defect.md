# fonts-embedded — seeded defect (render-level)

## What the render must exhibit

The defective render of `spec.json` sets the `support` region in a serif
fallback family (not Manrope). `pdffonts` on the rendered PDF must list
that family, so the `fonts-embedded` row fails on "every font is embedded
and is a family in the brand kit". Exactly one defect: the rest of the
render follows the spec (two pages, regions in their declared boxes).

## Why the spec alone cannot carry it

`collateral-spec.v1` has no font field: region keys are fixed to
`id, kind, box, text, placeholder, source`, and the validator rejects
arbitrary styling in text. Font selection is template and brand-kit code,
and embedding is a PDF-level fact measurable only on the rendered file.

## Fixed counterpart

See `fixed.md`. Same spec; the fixed render uses the pinned Manrope
static styles only (module PRD hard requirement: all fonts embedded and
from the brand kit), proven for the pinned toolchain in
`modules/pageforge/spike/` (C01).
