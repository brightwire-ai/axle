# type-size — seeded defect (render-level)

## What the render must exhibit

The defective render of `spec.json` sets the `support` body copy at
8 pt, below the brand-kit body floor. The floor the checker enforces is
the kit's; the module PRD's report bar names body >= 9.5 pt and captions
>= 7.5 pt, and this fixture's defective size (8 pt) is below the 9.5 pt
body floor. The `type-size` row fails. Exactly one defect: the headline,
ask and any captions stay at their theme sizes.

## Why the spec alone cannot carry it

The spec schema has no size fields — the validator rejects styling in
text, and region keys carry no type scale. Sizes are template and
brand-kit code, measurable only on the render.

## Fixed counterpart

See `fixed.md`: the `support` body at the theme body size, at or above
the kit floor.
