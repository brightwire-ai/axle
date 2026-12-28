# ink-outside-regions — seeded defect (render + declaration)

## What the render must exhibit

The template paints a photo credit line ("Photograph: Brightwire hub
floor, 2026") directly under the `flow` figure on page 2, in the band
y = 190.5 to 198.967 mm. In the defective spec no region declares it. The `ink-
outside-regions` row must fail closed on that render: the credit's PDF
glyphs are contained in no declared region, and uninstrumented ink is a
fail, not a pass. Exactly one defect: everything else the render paints
sits inside its declared region.

## Why the spec alone cannot carry it

The ink's existence and position are render facts. The spec's role here
is the declaration: absence of a region is only provable against the
rendered PDF's extracted glyph boxes and raster ink. The defective spec
is valid collateral-spec.v1 and its own text cannot reveal the missing
declaration.

## Fixed counterpart

`fixed.json`: the same structure plus a declared `photo-credit` region
(kind `figure`) whose box contains the painted credit line. The `ink-
outside-regions` row must pass on its render.
