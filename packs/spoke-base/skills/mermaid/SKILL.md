---
name: mermaid
description: >-
  Author Mermaid diagrams as fenced ```mermaid blocks (flowchart, sequence, ER, class,
  state, Gantt, C4-style); pick the diagram type by intent, keep diagrams small and
  labelled, keep the source in git. When a destination needs an image (Google Docs, Word,
  a website page, a PDF), render through the governed diagram_render tool, pass the
  visual check, and embed per destination. Never embed a diagram you have not looked at.
metadata:
  owner: axle-platform
  version: 2.1.0
  verification: fixtures/mermaid.eval.yaml
  origin: "v1 doctrine + governed rendering (fleet-rendering PRD); 2.1.0 Google Docs insert is gdrive_doc_insert_image with the workspace file from diagram_render"
---

# Mermaid: authoring, rendering, checking, embedding

Mermaid is the default diagram format for docs, wiki pages, runbooks and architecture
notes: open-source (MIT), text-first, git-diffable. The fenced source is always the
source of truth; a rendered image without its source committed or attached is a bug.
No paid Mermaid Chart API and no mermaid.ai dependency.

## 1. Authoring

````markdown
```mermaid
flowchart TD
    request[Request] --> auth{Auth OK?}
    auth -->|yes| handler[Handler]
    auth -->|no| denied[401]
```
````

### Which diagram type

| Type | Use when | Avoid when |
|---|---|---|
| `flowchart` | Control flow, decision trees, deploy paths, lightweight C4 sketches with `subgraph` | Deep class hierarchies |
| `sequenceDiagram` | Request/response, auth handshakes, multi-service call order | Static structure |
| `erDiagram` | Data models, entity relationships | Runtime behaviour |
| `classDiagram` | Domain types, interfaces, inheritance | Ops runbooks |
| `stateDiagram-v2` | Lifecycles and status machines | Pure call sequences |
| `gantt` | Schedules, phased rollouts | Topology |

### Style rules

- 15 to 20 nodes maximum; split large systems by concern
- Label edges (`A -->|allowed| B`) so meaning survives without prose
- One direction per document set (`TD` or `LR`); pick the direction that matches the
  reading flow of the destination (wide pages → `LR`, narrow docs → `TD`)
- Stable, descriptive node ids (`apiGateway`, not `A2`)
- `subgraph` for trust zones, networks and services instead of spaghetti edges
- No emojis in node labels (renderers mis-measure them)
- Never hard-code a tenant brand palette into shared docs; theming is the renderer's job

### Anti-patterns

ASCII box art; pseudo-UML prose; screenshots of draw.io; one god-diagram of everything;
a rendered image committed or embedded without its source.

## 2. Where rendering is needed — and where it is not

| Surface | What to deliver |
|---|---|
| Docs / wiki / Markdown in git | Fenced ```mermaid block only (Docusaurus and GitHub render it) |
| Chat (Mattermost) | Fenced block (renders in place) |
| Chat (Teams) | Fenced block, and say the reader sees source; attach a checked PNG if it matters |
| Google Docs | Rendered PNG (2x). After SHIP, `gdrive_doc_insert_image` with the workspace `file` (see google-docs) |
| Word / docx | Rendered PNG (2x) into the docx writer or office_document_save |
| Website page (site module MDX) | Rendered SVG committed to `site/media/diagrams/<name>.svg` with `<name>.mmd` beside it |
| Slides / PDF collateral | PageForge lane when available; otherwise PNG 2x + escalate if brand-critical |

If `diagram_render` is not available in your tool surface, deliver the fenced source,
say that rendering is not provisioned for this seat, and do not fake an image. Never
attempt `npx`, `mmdc`, or a headless browser yourself.

## 3. Rendering

Call `diagram_render` with:

- `slug`: the tenant the diagram is for (`hub` for hub work)
- `source`: the Mermaid source without the fence
- `format`: `svg` for websites and archives, `png` (`scale: 2`) for Docs/Word/chat
- `theme`: `brand` with `brand` set to the brand kit's diagram block when the tenant has
  one, else `default`
- `layout`: start with `dagre`; switch to `elk` when the deterministic checks or your
  own eyes report crossed or overlapping edges on a dense flowchart

The tool returns a PNG preview (look at it — it arrives as viewable content), a
`checks` list and render metadata. Error checks (`node_overlap`, `label_clipped`,
`label_overflow`, `canvas_too_large`) always mean FIX; warnings (`edge_crossing`,
`edge_label_overlap`, `too_many_nodes`) are for your visual pass to judge. A parse error
or failed check is a revision signal, not something to work around. The tool writes the
PNG or SVG to `diagrams/<sha16>.<ext>` in your workspace and returns `file`, `sha256`,
`checks` and `summary`. No base64 in the text. Do not pass `includeArtifact: true`; this
tool does not take that argument. The `file` path is what you embed.

## 4. The visual check (mandatory before any embed)

You are the first reviewer of your own diagram. Inspect the returned raster against:

1. **Crossed or overlapping edges** — would a reader trace the wrong arrow?
2. **Overlapping nodes or labels**, clipped or truncated text
3. **Density** — more than ~20 nodes or 3 levels of nesting: split it
4. **Direction and flow** — does the story read in one pass, left-to-right or top-to-bottom?
5. **Contrast and size** — labels legible at the destination's display size (a Docs
   inline image is ~6.5 in wide; a website figure may be smaller)

Fix by, in order: changing direction (`TD` ↔ `LR`); grouping with `subgraph`; switching
`layout: elk`; splitting into two diagrams; simplifying labels. Re-render and re-inspect.

**Cap: 3 revision rounds.** If the diagram still fails, stop fighting Mermaid and take
the fallback ladder: `marketing-diagram-svg` (hand-built SVG, marketing pack) → the
PageForge diagram lane (when provisioned) → escalate to a human with the best raster
attached and what you tried. Record the verdict (SHIP / FIX / ESCALATE) and attach the
final raster on the card or thread, like website screenshots.

## 5. Embedding per destination

**Google Docs** — after SHIP: call `gdrive_doc_insert_image` with `docId`, the exact
`heading` from `gdrive_doc_outline`, and `file` set to the path `diagram_render` returned.
The tool reads that PNG (at most 2 MiB) and inserts it directly below the heading. Do not
pass image bytes, and do not paste a public URL or a markdown image. Keep the `.mmd`
source in the project repo or attach it on the card so the diagram can be revised later.

**Word / docx** — pass the PNG to `write_docx.py` (office exec seats) or
`office_document_save` / `sharepoint_upload_file` (tool-only seats). PNG at 2x; let the
writer size it to the text column.

**Website (site module)** — commit the pair: `site/media/diagrams/<name>.svg` and
`site/media/diagrams/<name>.mmd`, reference `/media/diagrams/<name>.svg` from MDX with
real alt text. The normal content-repo PR review and dev-site screenshot loop applies on
top — the diagram check does not replace the page check.

**Wiki / docs sites** — do not embed images; the fenced block is the deliverable. Fenced
Mermaid renders only when the site has `@docusaurus/theme-mermaid` and
`markdown.mermaid: true`; if a page shows the source instead, the site config is the fix.

## 6. Verification

- The fenced source exists and parses; the reply or PR carries source, never only an image
- `checks` has no errors and a visual pass is recorded before any embed
- Destination got the right format (PNG for Docs/Word, SVG for web)
- No renderer invoked outside `diagram_render`

## PageForge handoff

When a Mermaid visual needs versioned storage, Pulse editing, a shareable
`/pageforge/mermaid/<id>` link, or later visual updates, delegate to the `pageforge`
specialist via `delegate_to_specialist(specialist="pageforge", ...)` (see
`pageforge-module`). It validates, renders via `pageforge_mermaid_render`, saves with
`pageforge_mermaid_save`, and returns the canonical URL and `revId`. Reuse verified
exports downstream with `pageforge_fetch_image`.
