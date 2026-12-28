# Diagram fixtures (C05)

All SVGs are REAL D2 0.9.0 output rendered with the pinned brand fonts:

```
d2 --layout=dagre \
  --font-regular  modules/pageforge/spike/fonts/manrope-regular.ttf \
  --font-semibold modules/pageforge/spike/fonts/manrope-semibold.ttf \
  --font-bold     modules/pageforge/spike/fonts/manrope-bold.ttf \
  <name>.d2 <name>.svg
```

Three of them are then post-edited copies (exact deltas below): D2's dagre
and ELK routers both reserve space for labels, so neither would produce a
label collision or an edge-through-node naturally. Each edit moves a text
anchor together with its D2 mask knockout rect (or a node rect together
with its label anchor), so the geometry stays self-consistent D2 output
with only the placement falsified.

## Theme padding derivation

D2 0.9.0's default theme auto-sizes a rect node to the label box its font
ruler measured plus **20.5pt left/right and 22.5pt top/bottom** (probed
2026-11-10 against real output: `rect.width − mask label width = 41` and
`rect.height − label height = 45` for every auto-sized node, at 16px and
24px, bold and italic; label centered; baseline = center − h/2 +
font-size). Constants: `bake.NODE_LABEL_PAD_X/Y`. Nodes with explicit
`width`/`height` break the contract (D2 pads 20pt vertically instead, or
moves an overflowing label below the shape) and are recorded unmeasured.

## Fixtures

| Fixture | Provenance | Expected |
|---|---|---|
| `d2-probe.svg` | real (C05 first half) | bake + arrow-direction baseline |
| `labels-clean.d2/svg` | real, untouched | everything passes |
| `multi-edge-shared-marker.d2/svg` | real, untouched | 3 edges share one stroke color, so D2 emits ONE `<marker>` def (in the first edge group) referenced by all three paths; bake must resolve it document-wide |
| `labels-node-overflow.d2/svg` | real, untouched | node `tiny` has explicit 60x30 (label wider than the node; D2 drops the label below the shape) → label unmeasured → `label-containment` fails closed, and the `hop` edge label fails closed too |
| `labels-edge-node-collision.d2/svg` | post-edited | the long `a -> b` label shifted 60pt left: `<text x="384"` → `x="324"`, mask `<rect x="120"` → `x="60"`. Its box now enters node `d`'s rect → `edge-label-collision` fails |
| `labels-overlap.d2/svg` | post-edited | second parallel label shifted 68pt right: `<text x="116"` → `x="184"`, mask `<rect x="22"` → `x="90"`. The two labels overlap → both edges fail |
| `labels-edge-through-node.d2/svg` | post-edited | disconnected node moved onto the `a -> b` path: `<rect x="150" y="0"` → `x="-17" y="80"`, `<text x="212" y="38.5"` → `x="45" y="118.5"` (anchor kept on the auto-size contract) → "edge crosses non-endpoint node" fails |
