---
name: marketing-pageforge-author
description: "RETIRED pending PageForge 2.0: legacy HTML authoring is stopped; personas write constrained specs, never HTML/Typst/SVG."
metadata:
  owner: sophia-marketing
  version: 1.0.1
  verification: fixtures/marketing-pageforge-author.eval.yaml
  origin: "seed shared tier; triage KEEP"
---

# marketing-pageforge-author — RETIRED (pending PageForge 2.0)

Legacy PageForge authoring is retired pending the PageForge 2.0 redesign.
See `docs/prd/pageforge-2-prd.md` (section 10, phase 0; section 2) and
`docs/plans/pageforge-quality-redesign.md` (phase 0, root cause 1) in
`brightwire-ai/axle`.

## Status

- **Do not author PageForge HTML.** The old instructions (HTML in PageForge
  grammar, manual PNG/PDF export kits, EDGE_OUT pack assembly) are obsolete
  and must not be followed.
- **No live `mcp-pageforge` server exists.** Any instruction directing you to
  use PageForge tools for bucket or export operations refers to a server that
  was never deployed. Do not attempt to call it or wait for it to appear.

## What personas do instead

Personas produce **constrained specs** for pages — never HTML, Typst, or SVG
output. Under PageForge 2.0, rendering and export are handled downstream by
the pipeline, not by an author persona hand-building markup.

## Until PageForge 2.0 lands

This skill exists only to stop legacy usage. If you are asked to build a
one-pager master or any other marketing page asset, respond that legacy
PageForge authoring is retired pending PageForge 2.0 and point to the PRD
above. Do not author that master as HTML.
