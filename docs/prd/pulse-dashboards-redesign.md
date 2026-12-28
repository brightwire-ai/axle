# Pulse dashboards redesign: from grid of boxes to HTML documents

| Field | Value |
|---|---|
| Status | PROPOSED v0.1 (prototype landed behind `featureFlags.dashboardsV2`; Gabriela reviews, Casey merges) |
| Date | 2026-09-22 |
| Source | Casey, 2026-09-21: "update the dashboards in the Pulse app to be HTML based instead of the boxy current state. In the legacy Pulse app, especially on the Brightwire spoke and the TENANT_B spoke, we had some really good-looking dashboards." |
| Parent PRD | `docs/prd/axle-platform-prd.md` 22.1 (Pulse: standardized framework, tenant content) |
| Runbook | `docs/runbooks/pulse-tenant-content.md` |
| Prototype | `services/pulse/lib/dashboards/v2`, `services/pulse/components/dashboards/v2`, `schemas/pulse-dashboard.v2.json`, `services/pulse/scripts/convert-dashboard.ts` |

## 1. Summary

The Axle Pulse renders every dashboard as a 12-column grid of equal white cards, one card per panel,
all client-side (`services/pulse/components/dashboards/renderer.tsx`). The dashboards Casey remembers as
good were not grids at all: they were hand-written HTML kiosk bundles (`public/kiosk/{tenant-b-energy,
finance-burn, sales-command}` in the legacy repo) with an editorial page structure, brand typography,
KPI bands, sections with subtitles and a source footer, loaded into Pulse through a sandboxed iframe.
They were beautiful and unmaintainable: 26–43 KB of bespoke JavaScript each, a postMessage bridge,
no brand-kit theming, not agent-authorable as a declarative spec, and they never made it to Axle
(the `kiosk/` prefix is empty in all three tenant buckets; Brightwire's `sales/command-center` and
`finance/burn-spend` render a 404 kiosk today).

This PRD proposes **pulse.dashboard.v2, a document model**: a dashboard is a content-repo file that
reads top to bottom (header, lede, KPI bands, sections, charts, tables, prose, footer), rendered to
HTML on the server by the framework from rows resolved through the *unchanged* dataset contract, with
a small server-side chart layer that follows the dataviz method, tenant brand chrome, light/dark and
print styles, and a converter from every existing v1 grid. The prototype is behind a feature flag;
existing v1 grids keep rendering exactly as before.

## 2. What made the legacy Brightwire and TENANT_B dashboards good

Sources: `gs://example-project-b-brightwire-dashboards/dashboards/**` (9 specs), `gs://example-project-b-tenant-b-dashboards/dashboards/**` (7 specs),
legacy repo `/home/casey/pulse/public/kiosk/*` (bundle HTML/CSS/JS), `/home/casey/pulse/docs/dashboards-plan.md`,
`/home/casey/gcp-admin-docs/docs/architecture/pulse-dashboards.md`.

The tenant specs fall into two kinds:

| Kind | Examples | What the spec is |
|---|---|---|
| Kiosk wrappers | Brightwire `sales/command-center.json` (`bundleId: sales-command`, 7 datasets), `finance/burn-spend.json` (`finance-burn`, 7 datasets), TENANT_B `operations/tenant-b-energy-kiosk.json` + public token copy (`tenant-b-energy`, 5 datasets, 30 s refresh) | one `html-kiosk` panel, `w:12 h:20–24`; all the design lives in the bundle |
| Vega grids | TENANT_B `operations/tenant-b-energy.json` (18 panels, "Pulse closest-parity (not pixel kiosk)" in its own footer), Brightwire `finance/accounting-overview.json` (17), `finance/my-costs.json` (22), `delivery/ops.json` (8), `marketing/overview.json` (4) | `pulse.dashboard.v1` grids of `vega-lite`, `markdown`, `table`, `kpi` panels |

What the bundles did that the grids cannot (from `tenant-b-energy/index.html`, `styles.css`; `finance-burn/index.html`, `styles.css`; `sales-command/index.html`, `styles.css`):

1. **A page, not a grid.** `<header class="page-header">` with an eyebrow ("Contemporary Arts Museum Houston · ERCOT"), a title, a one-paragraph intro and an "As of" stamp; then `<section class="board">` blocks each with a `section-head` (title + `section-sub` such as "What is generating electricity across Texas at this moment"); a `<footer class="source-attribution">`. Structure comes from headings and whitespace, not from card borders.
2. **Typographic hierarchy.** Eyebrows in small caps with wide tracking (`letter-spacing: 0.2em`), a large title, uppercase 0.7rem labels over 1.7rem tabular-numeral values, a takeaway sentence at 17px/600 (`finance-burn .takeaway`). Self-hosted brand faces: Manrope for Brightwire (`BRAND.md §2.3`), Newsreader + Archivo + Spline Sans Mono for the TENANT_B exhibit wall, mono for figures.
3. **KPI bands, not KPI boxes.** TENANT_B `.dashboard-summary` is one band with internal dividers (`.summary-stat` with `border-right`), value + unit + label; `finance-burn .kpis` is an auto-fit strip with label / mono value / sub-line.
4. **Purpose-built figures.** A proportional fuel-mix strip with monoline SVG icons per fuel, hero "building" tile, class-split cards (COGS / billable / opex with semantic colors), vendor and forward-cash tables with time-window chips, alert lists, initiative grids.
5. **Brand-native surfaces.** Paper background (`#f7f5f2` / `#fef7fe`), violet + gold, `border-top: 3px solid var(--violet)` on the header card, 10–12 px radii, purple-tinted shadows; the accent is used for chrome, not for every bar.
6. **One scroll.** The iframe is height-synced (`pulse-kiosk-height`), so the page scrolls, never a nested panel.

Why they still fail the platform rules: each bundle is bespoke code (no declarative spec for an agent to edit, contrary to the 2026-06 plan's "the agent's deliverable is a declarative JSON spec, never markup"); CSS tokens are hard-coded per bundle (brand kit changes do not flow through); data arrives over a postMessage bridge instead of the framework's server; colors are eyeballed (TENANT_B fuel palette `#f59e0b, #0ea5e9, #2563eb, #a855f7, #f97316, #57534e, #22c55e, #94a3b8` has no CVD validation); none of it is portable between framework versions.

## 3. What "boxy" means today

Code path: `app/dashboards/[section]/[id]/page.tsx` -> `components/dashboards/renderer.tsx` (`'use client'`) -> `lib/dashboards/layout.ts` -> panel components. Observed on the converted-in-place Vega grids (TENANT_B `tenant-b-energy`, Brightwire `accounting-overview`), which is what the two spokes see on Axle:

- Every panel is the same card: `dashboard-panel rounded-[var(--radius-card)] border bg-brand-surface shadow`, with an uppercase 12 px title. A section heading such as TENANT_B `sec-fuel` ("### Fuel Sources" + one line) is itself a 12x2 card containing only an `<h3>`; the "Source" footer is another card.
- KPI tiles are Vega text marks: `hero-load` is `{"mark": {"type": "text", "fontSize": 30, "color": "#0f766e"}}` inside a 3x3 card, hard-coded colors per tile (`#059669`, `#78716c`, `#2563eb`, `#7c3aed`, `#db2777`, `#0f172a`), no label hierarchy, no delta, no unit.
- Fixed row unit (`ROW_UNIT_PX = 72`) means cards are as tall as the grid says, not as tall as their content: `h:3` tiles float a 30 px number in 216 px of white; tables in `h:5` cards clip or scroll inside the card.
- Everything is fetched by the browser after paint: each panel calls `POST /api/datasets/<ref>/query` on mount (`vega-panel.tsx`, `table-panel.tsx`, `kpi-panel.tsx`), so a 17-panel page issues 17 requests and flashes 17 skeletons; there is no page-level "as of".
- Vega's default chrome (axis titles, tick fonts, tooltips) is themed only by `lib/brand/vega-config.ts`, which derives the categorical range from brand purple/gold tints (`categoricalRangeFromBrand`): eight near-purples, not a validated palette.
- Two shape mismatches make dashboards vanish: `schemas/pulse-dashboard.v1.json` had `additionalProperties: false` without `description`/`dataSources`, so Brightwire `finance/accounting-overview`, `finance/burn-spend`, both `finance/my-costs` were skipped at load (`[dashboards] skipping ...`); `accounting-overview` panel 16 (`reporting-archives`) uses `markdown` instead of `content`. The first is fixed in this PR (schema allows both keys); the second the converter tolerates.

## 4. Target design

### 4.1 Model: a dashboard is a document (`pulse.dashboard.v2`)

One JSON file per dashboard (`<slug>-content/dashboards/<name>.json`, published to the same bucket
paths as v1: `dashboards/shared/<section>/<id>.json`). Schema: `schemas/pulse-dashboard.v2.json`.

```jsonc
{
  "schema": "pulse.dashboard.v2", "id": "site-conditions", "section": "operations",
  "title": "Harbor Lab · Site and Grid Conditions", "visibility": "shared",
  "eyebrow": "Canary spoke · electricity, right now",
  "summary": "One paragraph lede (inline markdown).",
  "asOf": { "dataSource": { "ref": "demo-site-snapshot", "query": { "select": [{ "col": "as_of" }], "limit": 1 } } },
  "blocks": [
    { "id": "hero", "type": "kpis", "tiles": [ { "id": "load", "label": "Site load", "unit": "kW", "dataSource": {...}, "field": "site_load_kw", "delta": 4.2, "sense": "up-good" } ] },
    { "id": "today", "type": "columns", "ratio": [7, 5], "blocks": [ { "type": "chart", "chart": { "kind": "line", "x": "ts", "y": "load_kw", "area": true }, "dataSource": {...} }, {...} ] },
    { "id": "fuel", "type": "section", "title": "Fuel sources", "subtitle": "What is generating electricity right now", "blocks": [ { "type": "chart", "chart": { "kind": "strip", "category": "fuel", "value": "mw" } , ...}, {...} ] },
    { "id": "watch", "type": "callout", "tone": "warning", "markdown": "Where a persona writes the morning read." }
  ],
  "footer": "**Source:** ... (inline markdown)"
}
```

Blocks: `section` (title, subtitle, children), `text` (markdown subset; tones default / takeaway / note),
`kpis` (1–12 tiles: label, value or dataSource+field, unit, format, delta+sense, target meter, sparkline,
note), `chart` (`bar` vertical/horizontal, grouped/stacked/normalized; `line`/area, multi-series;
`strip` part-to-whole; `sparklines` small multiples), `table`, `columns` (ratio), `callout`
(info/good/warning/critical), `vega` (escape hatch: the legacy client renderer for anything the chart
layer cannot express), `embed` (a tenant kiosk bundle, same sandboxed iframe bridge as `html-kiosk`).
Markdown or MDX files were considered and rejected for v1 of this model: JSON keeps validation strict
(no markup in content), keeps the agent read-modify-write loop identical to today's, and the markdown
subset lives inside `text`/`callout`/`summary`/`footer` where prose belongs.

### 4.2 Rendering: HTML on the server

`app/dashboards/[section]/[id]/page.tsx` loads the document, `lib/dashboards/v2/resolve.ts` runs every
`dataSource` once (deduplicated by ref+query, four in flight) through `runNamedDatasetQuery` (manifest
-> managed `gs://` object -> embedded DuckDB, the same path the query API uses), and
`components/dashboards/v2/document.tsx` returns HTML. Charts are SVG (`line`, vertical `bar`) or plain
HTML (`kpis`, horizontal `bar`, `strip`, `sparklines`, `table`), sized by the block's share of the page
so text keeps its size. Every chart carries a `<details>` table twin. The only client code is a
hover layer (`hover.tsx`: crosshair + one tooltip listing every series at the nearest X, lifted bars,
keyboard focus mirrors hover) and the lazily loaded `vega`/`embed` wrappers. A failed dataset renders
"Data unavailable: ..." inside its block; the page never fails.

### 4.3 Charts: the dataviz method, applied

`lib/dashboards/v2/charts.ts` and `palette.ts` implement the skill's rules: form by job (stat tiles for
single values, bars for magnitude, lines for time, strip for part-to-whole, small multiples for eight
series), bars <= 24 px with a 4 px rounded data end and a 2 px surface gap between stacked segments,
2 px lines with an end marker and selective end labels, hairline solid grid, one axis per chart, a legend
for >= 2 series and none for one, categorical hues from the validated reference palette in fixed order
(never cycled; past eight folds into "Other"), the brand primary snapped into the lightness band for
single-series/emphasis (`snapAccent`: Brightwire `#331956` -> a mid violet), status colors reserved
(callouts, deltas). Validator run 2026-09-22 against Pulse's light surface `#fef7fe`: all checks pass,
contrast WARN on three slots -> relief rule satisfied by direct labels and the table twin. Dark steps
validated against `#1a1a19`.

### 4.4 Theming, responsive, accessibility, dark/light, print

- Brand kit -> chrome. `app/dashboard-document.css` reads the tenant tokens already injected by
  `BrandStyle` (`--color-brand-purple`, `-gold`, `-surface*`, `-border`, `-ink*`, `-muted`) for the
  eyebrow, header rule, section rules, tiles, links and the single-series accent. Series colors are
  never brand-derived (see 4.3). Fonts follow the app (`Manrope` today); a tenant `fonts` block in
  `brand.json` is Phase 2.
- Responsive: the document has `reading` (880 px), `wide` (1400 px, default) and `full` widths;
  `columns` collapse under 860 px; KPI bands reflow 4 -> 3 -> 2 per row; horizontal bars, strips and
  tables are HTML and reflow naturally; SVG charts scale with the block.
- Accessibility: semantic landmarks (`article`, `header`, `section[aria-labelledby]`, `figure` /
  `figcaption`, `footer`), `role="img"` with labels on plots, `role="meter"` on target bars, every
  mark focusable with a `<title>` and the same tooltip on focus, a table twin under every chart, no
  color-only identity (legend + direct labels), no markup from content (`markdown.tsx` never uses
  `dangerouslySetInnerHTML`; hostile input is rendered as text).
- Dark/light: the document carries both token sets; `?theme=dark` (and `data-theme` on the root)
  selects the dark steps. The OS preference is not honoured yet because the Pulse shell has no dark
  mode (open question 7).
- Print: `@media print` hides the banner, tooltips and table twins, keeps columns, avoids breaks inside
  blocks and drops the tinted borders to neutral.

### 4.5 Authoring and preview

Personas write or edit `<slug>-content/dashboards/*.json` through runner PRs (the same path as the wiki
and brand kit). Content CI validates each file against the schema named by `doc.schema`
(`pulse-dashboard.v1.json` or `pulse-dashboard.v2.json`, fetched from `axle` main) and publishes on
merge. Preview: with `featureFlags.dashboardsV2` on, every v1 grid has `?render=v2` (converted on the fly,
nothing stored) and the dashboards list badges documents; a persona previewing a PR renders the file
locally with `scripts/preview-document.tsx` (Phase 2 adds a PR preview route). The Pulse UI write path
(`PUT /api/dashboards/doc/...`) accepts v2 documents for agents that author at runtime.

### 4.6 Data contract: unchanged

`pulse.dataset.v1` manifests and structured queries are untouched; Pulse stays bucket-read-only. Two
small server-side shapes (`transform.filterIn`, `transform.fold`) exist only because pipelines have not
pre-shaped those rows yet; the guidance remains "pipelines pre-shape, dashboards select".

### 4.7 Migration

`lib/dashboards/v2/convert.ts` (CLI `scripts/convert-dashboard.ts <grid.json> <doc.json> [--id]`)
reads a grid as a page: panels sorted by row then column; panels sharing a row band become `columns`
with the v1 widths as the ratio; a leading markdown panel becomes eyebrow + summary; heading-only
markdown panels become `section` headers that own what follows; a trailing "Source"/"Notes" panel
becomes the footer; single-row Vega text marks become KPI tiles and neighbours merge into one band; a
"Data refreshed" text mark becomes the document `asOf`; Vega bar/line/area with simple encodings become
native charts (author category order and `sort` preserved; `fold`+`calculate` labels and `a || b`
filters mapped); facet-of-lines becomes `sparklines`; normalized single bars become `strip`; anything
else stays a `vega` block; tables and kiosks map 1:1. Output is deterministic and validated. Run against
the real TENANT_B `tenant-b-energy` (18 panels -> 2 KPI bands, a 7/5 split, two sections, footer, zero `vega`
fallbacks) and Brightwire `accounting-overview` (17 -> 1 KPI band, three 6/6 rows, alerts, notes, `asOf`
from `as_of_ts`, zero fallbacks). Kiosk bundles migrate as `embed` blocks until their bundles are
published to the tenant buckets or re-authored as documents (the point of this PRD).

### 4.8 Prototype renders (canary demo data, framework output)

| | |
|---|---|
| ![Site conditions, light](assets/pulse-dashboards-redesign/site-conditions.png) | ![Site conditions, dark](assets/pulse-dashboards-redesign/site-conditions-dark.png) |
| ![Converted ledger overview](assets/pulse-dashboards-redesign/ledger-overview-doc.png) | ![Site conditions, 420 px](assets/pulse-dashboards-redesign/site-conditions-mobile.png) |

Top left: `operations/site-conditions`, a hand-authored document. Top right: the same in dark. Bottom
left: `finance/ledger-overview-doc`, converted from a v1 grid of the finance-overview shape (KPI text marks,
bars beside a table, notes). Bottom right: the document at phone width.

## 5. Cost and effort

| Item | Estimate |
|---|---|
| Prototype (this PR): schema, types, converter, resolver, chart layer, document renderer, hover layer, CSS, CLI, preview, 48 tests, docs | done; ~1 agent-day |
| Phase 1 hardening (below) | 2–3 agent-days, one reviewer pass |
| Phase 2 (public documents, PR preview, fonts, more chart kinds) | 3–4 agent-days |
| Phase 3 (re-author the three kiosk dashboards as documents; retire `embed`) | 1 agent-day per dashboard with the owning persona |
| Run cost | none beyond today: server rendering replaces N client queries with the same N DuckDB queries in one request; no new services, buckets or IAM |
| Image | one Cloud Build per axle merge, as today |

## 6. Plan

Per the implementation-plan template (`docs/plan/axle-implementation-plan.md`) every plan starts with a
P0 research phase; each phase has exit criteria and the next does not start until they are met.

| Phase | Outcome | Exit criteria |
|---|---|---|
| P0 Research (done, this document) | Legacy specs and bundles read; "boxy" code paths named; dataviz method applied; two tenant grids converted without fallbacks | This PRD reviewed by Gabriela; Casey compares classic vs document on Brightwire and TENANT_B |
| P1 Prototype (done, behind flag) | `pulse.dashboard.v2` schema, converter, server renderer, `?render=v2`, canary demo, flag on canary + Brightwire + TENANT_B | Tests pass (226); image built and signed; canary renders `operations/site-conditions` and `finance/ledger-overview(-doc)` from demo datasets; tenant docs `tenant-b-energy-doc` and `accounting-overview-doc` render in their own Pulse |
| P2 Harden | Public documents (server-side `publicSafe` allowlist on the token path, `mint` accepts v2), PR preview route for content repos, `brand.json` fonts, `bar` labels policy, time axis in local tenant time zone, `heatmap` and `dumbbell` kinds if a tenant needs them, hover layer on touch, dark mode following the shell, print check on Chrome and Safari, content-CI template updated in `axle` for new spokes | Two personas author a document by PR end-to-end; Lighthouse a11y >= 95 on the canary document; `--pairs all` validation for any scatter/small-multiples kind added |
| P3 Migrate | Converter run for every v1 grid in each content repo (ids keep `-doc` until the owner accepts, then replace); kiosk dashboards re-authored as documents with the owning persona; `client-dashboard` skill in `agent-packs` teaches v2 first | Every tenant dashboard has a document; `embed` count is zero on Brightwire and TENANT_B; v1 renderer marked legacy |
| P4 Retire | Remove `?render=v2`, default new dashboards to v2, keep v1 read path for one release, then remove the grid renderer | No v1 documents in any bucket for one release cycle |

## 7. Open questions

1. **Ids for converted documents.** The prototype publishes `<id>-doc` beside the v1 grid so both render. Replace in place (same id, `?render` no longer needed) once the owner accepts, or keep both for a release?
2. **Who owns the "morning read"?** `callout` and `text` blocks are where a persona writes the takeaway; should the daily digest job (ADR-006) update those blocks by PR, or should they read from a dataset row so no PR is needed per day?
3. **Brand fonts.** Legacy bundles self-hosted their faces. Do we add `fonts` to `brand.json` (woff2 in the tenant bucket, served through Pulse) in Phase 2, or keep the framework face?
4. **Time zones.** Axes and as-of stamps render in UTC. Tenant time zone in `pulse-values.yaml` or in the document?
5. **Chart kinds.** Bars, lines/areas, strip and sparklines cover the 16 tenant specs. Heatmap (legacy `echarts` seam) and scatter are not needed by any current dashboard; add on demand?
6. **Kiosk bundles.** Republish the three legacy bundles to the tenant buckets (via `kiosk/` in the content repos) so `embed` works during P3, or skip straight to documents?
7. **Dark mode.** The Pulse shell is light-only; documents support dark via `?theme=dark`. Add a shell theme toggle so the OS preference can be honoured?
8. **Public documents.** Phase 2 as scoped, or is public sharing of documents needed before the TENANT_B exhibit wall (`tenant-b-energy-kiosk` public token) is re-authored?
9. **Where the v1 skips were silent.** Four Brightwire/TENANT_B dashboards were invisible on Axle because of two schema keys; should content CI fail (not warn) when a published object is not listed by Pulse after publish?
