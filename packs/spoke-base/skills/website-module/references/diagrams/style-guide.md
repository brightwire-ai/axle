# Default diagram style

Choose topology from meaning: hub for shared control, flow for sequence, timeline for
verified milestones, stack for containment, cycle for a real feedback loop, comparison for
parallel alternatives. Do not add arrows merely because concepts share a page.
Use brand gradients, a soft focal glow, quiet secondary nodes, fine connectors, whitespace
and short SVG text labels. Put explanations and scope qualifiers in a visible caption.
Facts must be traceable to the approved page.

## Motion recipe

Reusable CSS tokens in `SystemDiagram.astro.example`:

```css
--diagram-draw: 1.1s;
--diagram-stagger: 70ms;
--diagram-fade: 150ms;
--diagram-pulse: 3.2s;
--diagram-ease: cubic-bezier(.22, 1, .36, 1);
```

Normalize connectors with `pathLength="1"`, `stroke-dasharray: 1`; animate
`stroke-dashoffset` from 1 to 0. Write paths from the focal/source point outward.
Start node fades after their incoming lines finish, staggering roughly 70ms. Finish the
whole entrance under 1.5s: for larger diagrams shorten the draw to
`min(1.1s, 1.3s - (nodeCount - 1) * 70ms)` or split into smaller diagrams. Do not keep
adding delays. Use calm ease-out; no bounce, spin or attention-seeking zoom.
One ambient motif: paired focal pulse rings, 3.2s duration, 1.6s offset, after entrance.
Use CSS-only animation: no JavaScript animation, canvas, Lottie, GIF or SMIL.

Default CSS shows the finished state. Place animation inside
`@media (prefers-reduced-motion: no-preference)` so reduced motion shows all nodes and
complete connectors with pulse rings hidden. Never make understanding depend on motion.

## Adapt the reference

Copy `SystemDiagram.astro.example` into a permitted tenant directory under CODEOWNERS.
Derived from ArchitectureDiagram: normalized paths, unique IDs and bounded entrance.
It supports flow, stack, hub, cycle and comparison. For a timeline, adapt flow geometry with
verified milestone labels. Preserve relationships when adapting mobile geometry.

Pass a unique `id`, `title`, `caption`, `shape` and `nodes: [{label, detail?}]`.
MDX imports use `@kit/components/...`; Astro page imports may be relative.
Without reviewed overrides, use permitted static SVG media with adjacent accessible text;
disclose animation support is unavailable. Do not bypass content checks.

## Do / don't before preview

- **Do:** use responsive `viewBox`, `role="img"`, descriptive `aria-label`, visible caption
  and unique gradient/filter/marker IDs per instance, including alternate layouts.
- **Do:** check actual rasters at desktop 1280 and mobile 390 (also 320 for narrow labels),
  and inspect reduced motion. Reflow into a vertical layout rather than shrinking text.
  Keep equivalent relationships in both layouts, labels readable, connectors clear of text,
  and every label inside its box. Use at least ~14px rendered text on the narrow layout.
- **Do:** keep the diagram static and fully understandable with reduced motion.
- **Don't:** use clip-art, raster images of diagrams, rainbow colours, cramped labels,
  crossed connectors without meaning, or a generic hub-and-spoke for every subject.
- **Don't:** add heavy JS animation, canvas, Lottie, GIF, bounce/spin, multiple ambient loops,
  unreadable mobile diagrams, or numbers/claims absent from the approved page.

Reject any checklist miss, entrance over 1.5s, or inaccurate topology/labels.
Review the rendered result; a green build alone is insufficient.
