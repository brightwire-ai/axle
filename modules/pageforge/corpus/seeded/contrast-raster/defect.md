# contrast-raster — seeded defect (render-level)

## What the render must exhibit

The defective render of `spec.json` composes a mid-tone photograph as
the background of the `support` region (a decorative background, masked
for ink purposes, so the text glyphs stay inside their declared region).
The declared token pair — ink on paper — passes `contrast-tokens`, which
is exactly the blindness this row exists to catch: the plate PNG of page
1, with text regions filled by their background and no glyphs, sampled
inside the `support` text box, must yield a median mid-tone whose ratio
against the ink text color is below 4.5:1. The `contrast-raster` row
fails. Exactly one defect: every other text box samples its declared
background and passes.

## Why the spec alone cannot carry it

Sampling requires the rendered raster. The spec declares boxes and copy
only; a photograph or gradient behind text is invisible to the token
pair, and the module PRD's withdrawn "per-render sampling is
unnecessary" sentence is why this row exists (PRD 6.1).

## Fixed counterpart

See `fixed.md`: the same spec with the `support` region set on the plain
paper field (the photograph, if present at all, sits beside the text,
not under it), so the sampled plate median is the paper color and the
row passes.
