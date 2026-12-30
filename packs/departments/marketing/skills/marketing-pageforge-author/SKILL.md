---
name: marketing-pageforge-author
description: "Legacy PageForge HTML authoring stays retired. Track A editable draw.io diagrams and Mermaid visuals are live via pageforge-module, the pageforge specialist, and mcp-pageforge."
metadata:
  owner: sophia-marketing
  version: 2.0.0
  verification: fixtures/marketing-pageforge-author.eval.yaml
  origin: "seed shared tier; triage KEEP; 2.0.0 (2026-12-30): distinguish retired legacy HTML/Track B collateral from live Track A editable diagrams via mcp-pageforge"
---

# marketing-pageforge-author — Legacy HTML Retired (Track A Diagrams Live)

Legacy PageForge **HTML authoring** stays retired pending PageForge 2.0 Track B
branded collateral. See `docs/prd/pageforge-2-prd.md` and
`docs/plan/pageforge-mcp-delegation-plan.md` in `brightwire-ai/axle`.

## What is retired

- **Do not author PageForge HTML.** The old HTML grammar, manual PNG/PDF export
  kits, and EDGE_OUT pack assembly remain obsolete and must not be followed.
- **Track B brochures/one-pagers** stay gated separately: produce constrained
  specs only, never hand-built HTML, Typst, or SVG collateral masters.

## What is live instead (Track A)

- Editable **draw.io diagrams** and **Mermaid visuals** are live via the
  **`pageforge-module`** skill, the **`pageforge`** runtime specialist
  (`DATA_DOMAINS.pageforge`, `exclusive-write`), and the hub **`mcp-pageforge`**
  MCP server.
- Hand off diagram creation, updates to pasted `/pageforge/<kind>/<id>` links,
  and folder organization via `main` (which routes them to the `pageforge`
  specialist via `delegate_to_specialist(specialist="pageforge", ...)`). Do not
  call `delegate_to_specialist` directly from `sophia-marketing`.
- Reuse verified diagrams in Website, Google Docs, Word, or Presentations via
  `pageforge_fetch_image` (see `pageforge-module`; request via `main` if not
  granted on your seat).
