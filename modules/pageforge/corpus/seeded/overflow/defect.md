# overflow — seeded defect (measurement-level)

## What the render must exhibit

The `support` region declares an 85 x 21.167 mm box (60 pt, about 4.5
lines at the theme leading) but carries roughly 430 characters. At the
theme body size (module PRD floor: body >= 9.5 pt) the copy sets about
nine lines, which cannot fit 60 pt. The render must paint the full copy
at theme size with no clip (`clip: true` is forbidden on a text region),
so the `overflow` row fails: measured content height exceeds the declared
box height. Exactly one defect — the box, region kinds and everything
else match the fixed counterpart.

## Why the spec alone cannot carry it

Overflow is a measurement: line breaking and font metrics decide how many
lines the copy sets, and both exist only in the render. The spec carries
the seed (long copy in a small box); the checker's `overflow` row reads
measured metadata plus PDF glyph boxes, and only that measurement can
turn the seed into a fail.

## Fixed counterpart

`fixed.json`: identical structure, the copy shortened to a sentence that
fits the box. The `overflow` row must pass on its render.
