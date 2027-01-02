# PageForge module PRD: an installable collateral renderer for Axle spokes

| Field | Value |
|---|---|
| Product | `modules/pageforge`: an opt-in Axle module (PRD 14.2 M1-M12) that renders customer-ready collateral (PDF reports and one-pagers, decks, diagrams, social images) from a content spec and a per-spoke brand kit, stores versioned assets with machine check reports in a tenant assets bucket, and exposes a governed tool surface (`mcp-pageforge`). Replaces the PageForge feature built into the Pulse image |
| Status | DRAFT v0.1 for reviewer seat review, owner decisions on the EPIC card |
| Date | 2026-09-23 |
| Author | Claude (Fable 5.1) with the owner |
| Parent | `docs/prd/pageforge-collateral-prd.md` (v0.1): the candid assessment of the legacy PageForge and the exemplar marketing loop. This PRD carries its technical half (sections 2.1, 2.3 causes 1-6 and 10, 3, appendix A) forward and supersedes them. The team, skills, harness and board half moves to a separate PRD (`docs/prd/collateral-team-prd.md`, to be written) |
| Amends | Axle Platform PRD 14.2 data-class table (PageForge row: "tenant docs bucket" becomes a tenant assets bucket) and 22.1 ("PageForge documents and decks" row); `docs/plan/platform-improvement-backlog.md` idea M1 (decision: module) |
| Companion | `docs/runbooks/module-authoring.md`, `docs/runbooks/mcp-server-porting.md`, `docs/plan/site-module-plan.md` (media lane and `brand.json` tokens), `docs/plan/skill-triage-2026-09-20.md` (`client-pageforge` REWRITE, `spoke-pageforge` DROP) |
| Plan | `docs/plan/pageforge-module-plan.md`, written after the P0 spike (section 7) |
| Cost estimate | dev: 25-30 runner cards at the measured USD 5-25 per card, so about USD 300-500 in LLM and runner spend, plus 6-8 human hours (Terraform apply, fleet PRs, font licence check, gate reviews); run: USD 10-15 per opted-in spoke per month (section 7.3) |

Historical decision records are marked; current canary decision: ADR-017.

---

## Executive summary

PageForge today is a Pulse feature flag, off on every spoke, whose PDF route answers 501 on Axle because nothing sets `PAGEFORGE_PDF_URL`. Its design asks an agent to hand-write a complete HTML document into the tenant docs bucket and asks Chromium to behave like a print engine. The parent PRD showed why that produced mediocre collateral: Paged.js stripped, fonts never embedded, no bleed, silent rescale, a 6,587-line skill standing in for a template engine, and collateral drafts sharing a prefix with the documentation site.

This PRD makes PageForge an installable module with four properties:

1. **Personas write content, not HTML.** A collateral spec (Markdown with YAML front matter and a small set of typed blocks) is the only persona-facing input. Templates are module code, versioned and tested against golden renders.
2. **A real typesetting engine.** Typst compiles every PDF and raster output. Fonts embed by construction, running headers and page numbers are template code, bleed and crop marks are arithmetic, and a document that does not fit fails the render instead of shrinking. No browser is anywhere in the pipeline.
3. **One brand contract per spoke.** `brand.json` v2 carries fonts, palette, logo variants, chart and diagram themes, social defaults and machine-checkable rules. The renderer validates it before rendering and generates every derived token from it. The hand-maintained CSS kit is deleted.
4. **Governed tool surface, separate store.** `mcp-pageforge` is the only path to the renderer. Assets land in a dedicated tenant assets bucket with versioned outputs, machine check reports and a gated `published/` prefix. Nothing reaches the docs bucket, the documentation site or the RAG corpus. Personas never hold bucket credentials.

Pulse keeps a thin, read-only PageForge browser over the assets bucket (list, preview, download, checks, publish state), shown only when the module is opted in. The upload, rename, move, PDF and PNG routes are deleted.

Out of scope here, and in the companion team PRD: personas, seats and models; the five collateral lifecycle skills; the Content board and card templates; the retirement of the legacy `marketing-*` skills.

---

## 1. Current state (verified 2026-09-23)

| Area | State | Source |
|---|---|---|
| Surface in Axle | `services/pulse/app/pageforge/*` browser and preview pages; API routes `list`, `folders`, `documents`, `upload`, `rename`, `move`, `brand-kits`, `pdf`, `png`; nav item behind `features.pageforge` | `services/pulse/lib/nav.ts` `buildNavItems`, `services/pulse/app/api/pageforge/**` |
| Fleet state | `featureFlags.pageforge: false` on all 8 spokes; no spoke sets `docsBucket` for PageForge use | `your-org-fleet:spokes/*/pulse-values.yaml` |
| Renderer | HTML in `documents/<slug>.html` -> `lib/pageforge/inline.ts` (inlines `brand-kits/<slug>.css`, base64-inlines `src=`/`href=` assets, strips Paged.js, adds a fonts-ready shim) -> Gotenberg 8 on Cloud Run over an OIDC token minted from the metadata server -> PDF cached at `pdf-cache/<slug>.<generation>.pdf` -> `mupdf` WASM to PNG | `services/pulse/lib/pageforge/{inline.ts,pdf-cache.ts,raster-pdf.ts}`, `app/api/pageforge/pdf/[...slug]/route.ts` |
| PDF path on Axle | `PAGEFORGE_PDF_URL` is a raw env var absent from `schemas/pulse-config.json` and from `charts/axle-spoke/templates/pulse.yaml`; the route returns 501 "PDF service not configured" | `route.ts:92`; `charts/axle-spoke/values.yaml` pulse block |
| Storage | The tenant docs bucket (`pulse.config.docsBucket` -> `PULSE_DOCS_BUCKET`, comment "docs backs PageForge"), prefixes `documents/`, `brand-kits/`, `trash/`, `pdf-cache/`. The docs module builds its Docusaurus site from the same `documents/` prefix and the rag-api indexer reads it | `charts/axle-spoke/values.yaml:749-752`; `modules/docs/data-contract.yaml` `documents`; `modules/docs/image/build.js` |
| Inputs | Raw `.html` only (upload rejects everything else, 5 MB cap); assets under `documents/<folder>/assets/<doc>/`; one CSS kit per tenant | `app/api/pageforge/upload/route.ts` |
| Brand kit | Pulse already reads `brand.json` and the logo from the dashboards bucket `brand/` prefix, published there by the tenant content repo | `services/pulse/README.md` "Brand kit" row; `lib/brand/remote.ts` |
| Fonts, charts, diagrams, decks, social sizes | None of these exist as capabilities: fonts declared but never loaded, no chart or diagram engine, decks are a 1280x720 `@page` HTML, social sizes an explicit non-goal | parent PRD 2.1 with line citations into the legacy skill |
| Agent path | Legacy skill CLIs with direct bucket access (`PAGEFORGE_BUCKET`, `PAGEFORGE_SA_KEY_FILE`) and `kubectl cp`; no MCP server; `spoke-pageforge` provisions buckets from inside an agent | parent PRD 2.1; triage verdicts REWRITE and DROP |
| Platform PRD | 14.2 lists PageForge as a module with data class "tenant docs bucket, no database, no secrets"; the code is a Pulse feature. Backlog idea M1 asks module, feature, or drop | `docs/prd/axle-platform-prd.md:383`; `docs/plan/platform-improvement-backlog.md:152` |

Three consequences drive the design: the renderer cannot do print, every asset is bespoke HTML, and collateral shares a bucket prefix with the documentation site.

---

## 2. Decisions this PRD takes

| ID | Decision | Alternatives considered |
|---|---|---|
| D1 | **Module, not feature.** `modules/pageforge` per PRD 14.2, opt-in through `spokes/<slug>/modules.yaml`, no zero-replica placeholder. Answers backlog M1 | Keep as Pulse feature with a `module-tools` PDF Job (backlog proposal): leaves the renderer inside the framework image, ties collateral to the docs bucket, no data contract, no tool tiers |
| D2 | **Typst is the engine for every PDF and raster output.** Reports, one-pagers, deck PDFs, social PNGs and page previews compile from Typst source that the renderer generates from the spec. No Chromium, Paged.js or Gotenberg | Chromium + Paged.js at render time (parent PRD default): recovers running elements but keeps a browser's print model, a 400 MB image, 1-2 GiB memory, the overflow-rescale behaviour and the preview/PDF pagination drift. Both engines side by side (parent PRD O3): two template languages, two check suites |
| D3 | **Dedicated tenant assets bucket** `<prefix>-<slug>-assets`, a new `assets` purpose in the Terraform storage module. Shared with the site module's `media/` lane (site plan section 3) under one data contract | `collateral/` prefix in the docs bucket with the docs builder taught to ignore it: one mistake in an exclude list puts drafts on the documentation site |
| D4 | **Renderer per spoke namespace** as a module Deployment under the tenant identity; `mcp-pageforge` hub-side reaches it the way `mcp-planka` reaches Planka | One hub renderer with per-tenant identity: cheaper, but tenant fonts, brand files and unpublished drafts cross the tenant boundary (M3) |
| D5 | **Personas write specs; the `typst` and `html` kinds are denied to them by tool policy.** Template engineering is runner work on `axle` | Let personas write Typst directly: recreates the hand-written HTML problem in a new language |
| D6 | **Previews return to agents as image content, to humans through Pulse SSO routes.** No signed URLs, so no signing key in the spoke | Signed GCS URLs (parent PRD): needs `iam.serviceAccounts.signBlob` on the tenant GSA or a private key, and links leak |
| D7 | **Publish is a human act in P1** (Pulse admin, `pulse-admins` group) and a gated destructive tool in P3 once the Control API approval store exists | Agent publish from day one: the gateway answers 403 `approval_required` for destructive tools and approvals are a Control API follow-up (porting runbook section 1) |

Open questions for the owner are in section 8.

---

## 3. Target design

### 3.1 Module package

```
modules/pageforge/
  module.yaml           category: documents; hostname: none (Pulse is the human UI; the renderer has no
                        public route); sso: none; agentToolSurface: {type: mcp-server, server: pageforge};
                        lifecycle: install fleet-pr, upgrade (preSyncBackup none, migration none,
                        postSyncVerify argo-postsync-job, rollback fleet-pr), disable values,
                        uninstall platform-job with retainDataUntil; profiles [lite, standard, regulated];
                        channel candidate
  data-contract.yaml    assets bucket (tenant-data; prefixes collateral/, published/, legacy/; gcs-versioning;
                        retain on disable, retain-until-date-then-platform-job on uninstall); brand kit read
                        from the dashboards bucket brand/ (never written); no database, PVC or secrets
  chart/                Deployment pageforge-render (1 replica; requests 250m / 512Mi, limits 1 CPU / 1Gi;
                        read-only root, non-root, emptyDir /tmp and /cache; no SA token), Service :8080,
                        NetworkPolicies (ingress only from platform pods labelled
                        app.kubernetes.io/name=mcp-pageforge and from the spoke's pulse pods for the
                        preview proxy; egress metadata server and Google APIs), PostSync verify Job,
                        values per the axle-spoke key contract; chart/tests/run.sh
  image/                Dockerfile (digest-pinned debian-slim): typst, d2, vl-convert, node:22 runtime for
                        the render server and pptxgenjs, poppler-utils (pdffonts, pdfinfo), qpdf,
                        fonts/ baked; render server; cloudbuild.yaml (build, smoke, push, cosign)
  templates/<family>/<name>/{template.typ, schema.json, golden/}
  fonts/                OFL fonts as .otf/.ttf with LICENSE files (Typst reads them from --font-path)
  brand/                brand-kit.v2.json schema copy, validator, default neutral brand kit for the verify suite
  golden/<kind>/        references.md, spec.md, expected.pdf, expected-p01.png, checks.json per template
  verify/verify.sh      health, brand kit validation, golden report render, checks pass, tool smoke
```

Everything listed follows `docs/runbooks/module-authoring.md` section 1; the chart test asserts the admission contracts (digest images, limits, no SA token, non-root, read-only hooks, no hook mounts a PVC).

### 3.2 Renderer service (`pageforge-render`)

A small Node HTTP server in the spoke namespace wrapping the CLIs. Stateless; the assets bucket is the only state.

| Route | Purpose |
|---|---|
| `GET /healthz`, `GET /readyz` | liveness; readiness checks the brand kit loads and validates and the font directory is complete |
| `GET /templates` | families, templates, their block schemas and golden preview paths |
| `GET /brand` | the resolved brand kit and its validation report |
| `POST /render` | spec (inline or bucket path) -> new asset version; returns version id, checks summary, preview paths |
| `POST /export` | additional formats for a version (`pptx`, `print`, social size set) |
| `POST /check` | re-run the check suite on a version |
| `POST /publish` | copy a version to `published/<asset>/`; callable only by Pulse (P1) and by `mcp-pageforge` with an approval id (P3) |
| `GET /assets`, `GET /assets/<asset>`, `GET /assets/<asset>/<version>/<file>` | listing and file access for Pulse and the MCP server |

**Pipeline for one render:**

1. Parse and validate the spec: front matter against `schemas/collateral-spec.v1.json`, typed blocks against the template's `schema.json`. Unknown block, missing required field, or a `kind` the caller may not use: 422 with the field path.
2. Load and validate `brand.json` v2 from the dashboards bucket `brand/` prefix (cached by generation). Missing font file, unresolvable logo variant, or a forbidden text/background pair among the template's declared pairs: 422 naming the rule. A brand kit failure is never the critic's problem.
3. Sub-renders into a work directory: charts (Vega-Lite spec plus the brand chart theme -> SVG via `vl-convert`; categorical palette validated), diagrams (D2 source plus the brand diagram theme -> SVG via `d2`; post-layout label bounding boxes checked against node boxes), images (resize, effective DPI check, alt text required).
4. Generate Typst source: the template's `template.typ` imported with a `brand` dictionary (fonts, tokens, logos, sizes) and a `doc` dictionary (front matter and the typed blocks as Typst content). Markdown body converts to Typst markup in the renderer (headings, lists, emphasis, links, tables, footnotes); raw Typst in a spec is rejected.
5. Compile: `typst compile --font-path fonts/ --root work/` to `out.pdf`; `--format png --ppi 144` for `p01.png`…; for the `print` variant the template is compiled again with the trim box grown by the bleed and crop marks drawn by the template; social kinds compile straight to PNG at the platform's pixel size (page size in points, `--ppi` chosen for the exact pixel dimensions). Decks compile to PDF plus a slide model JSON that `pptxgenjs` turns into `deck.pptx` (text as text, images as images, fonts declared with a fallback map).
6. Checks (section 3.6) run on the outputs and produce `checks.json`.
7. Write `collateral/<kind>/<asset>/<version>/` with `spec.md`, `render.typ`, `out.pdf`, `out-print.pdf` (when requested), `deck.pptx` (decks), `p01.png`…, `checks.json`, `manifest.json` (source hash, brand kit generation, template version, renderer image digest, renderer identity, caller persona from the gateway header). Return the version id and the checks summary.

Renders are idempotent on (spec hash, brand generation, template version, renderer digest): an identical request returns the existing version. Typst compiles a 20-page report in well under a second, so the renderer needs no queue; concurrency is bounded by a semaphore (4) and a 60 s per-render timeout.

### 3.3 Inputs: the collateral spec (`collateral-spec.v1`)

A Markdown file with YAML front matter and typed fenced blocks. Personas and the lifecycle skills write only this.

```markdown
---
kind: report                 # report | onepager | deck | diagram | social | chart
template: report/brief       # family/name from GET /templates
format: letter               # letter | a4 (report, onepager); 16x9 (deck); platform id (social)
title: AI Control Plane
subtitle: Governance for agent teams
audience: CTOs at mid-market energy companies
claims_source: positioning/ai-control-plane.md   # path in the tenant content repo; the critic's source
expected_pages: 8
variants: [screen, print]
---

# Section heading

Body copy in Markdown. **Bold**, *italic*, links, lists, tables and footnotes are allowed.

:::stat value="43%" label="fewer escalations" source="pilot-2026-q2"
:::

:::figure chart=data/escalations.vl.json caption="Escalations per week, pilot cohort"
:::

:::diagram d2=diagrams/control-plane.d2 caption="Where the hub sits"
:::

:::quote who="Operations lead, pilot customer"
Text of the quote.
:::

:::cta label="Book a walkthrough" url="https://example.com/contact"
:::
```

Typed blocks in v1: `stat`, `figure` (chart, image), `diagram`, `quote`, `cta`, `callout`, `table` (CSV or inline), `columns`, `slide` (deck only, with a `master` attribute), `notes` (deck speaker notes). Each template declares which blocks it accepts and their limits in `schema.json` (a `deck/sales` slide accepts one figure; a `social/stat` accepts exactly one `stat`). Data files (`data/*.vl.json`, `data/*.csv`, `diagrams/*.d2`, `assets/*`) travel with the spec: inline in the tool call as a file map, or as a path under `collateral/<asset>/` in the tenant content repo, which the module reads from the bucket the content repo publishes to.

Two further kinds exist for runners only, denied to personas by tool policy: `typst` (a raw Typst document, for template engineering and golden fixtures) and `svg` (hand-tuned diagram masters).

### 3.4 Brand kit contract (`brand-kit.v2`)

`brand/brand.json` in the tenant content repo, published to the dashboards bucket `brand/` prefix as today, schema at `schemas/brand-kit.v2.json`, validated by content-repo CI and by the renderer at load. v2 is a superset of the nine-colour v1 Pulse reads today, so Pulse keeps working during migration.

| Block | Contents |
|---|---|
| `fonts` | `heading`, `body`, `mono`: family name, files under `brand/fonts/` (`.otf`, `.ttf`, `.woff2` converted at load), licence note, fallback stack for PPTX |
| `type` | modular scale, line heights, minimum sizes per role (body, caption, slide title, slide body, social text) |
| `palette` | v1 colours plus surfaces, text primary and secondary, chrome gradient stops, status set |
| `logos` | variants by background (`light`, `dark`, `mono`, `mark`) with minimum sizes; files under `brand/` |
| `chart` | categorical order of 6-8 hues validated by the dataviz palette rules on light and dark surfaces, sequential hue, diverging pair, status colours never used as series |
| `diagram` | node fills and strokes, label colours, arrow style, group backgrounds |
| `social` | default background per template, watermark placement, safe-area insets |
| `rules` | machine rules: `forbiddenPairs` (text on background), `minContrast` (4.5 body, 3.0 large), `minSizes` |

The renderer generates every derived artefact from this file: the Typst `brand` dictionary, the Vega-Lite theme, the D2 theme, and, for the site module, a CSS custom-properties file if it wants one. `brand-kits/<slug>.css` in the docs bucket is deleted. The exemplar spoke's `BRAND.md` 2.1-2.6 maps onto v2 one-to-one (parent PRD 3.4); the `brand-extraction` skill (team PRD) drafts v2 for a new spoke and runs the validator.

### 3.5 Templates and golden renders

Templates are module code: `templates/<family>/<name>/template.typ` plus `schema.json` (accepted blocks and limits) plus `golden/` (one spec, its expected PDF and first-page PNG, its `checks.json`). Families in v1:

| Family | Templates | Notes |
|---|---|---|
| `report` | `brief` (4-12 pages), `whitepaper` (8-40) | Page masters: cover, section opener, body with running header and page number, back cover. Letter and A4. `print` variant adds 3 mm bleed and crop marks |
| `onepager` | `product`, `case`, `governance` | Report rules at exactly one page; a second page fails the render |
| `deck` | `sales`, `discovery` | 16:9; slide masters cover, agenda, statement, divider, two-column, figure, quote, closing; body budget per master |
| `diagram` | `architecture`, `process`, `timeline` | D2 themes; output SVG (text as text) and PNG at 1x and 2x, transparent and on brand ground |
| `social` | `announcement`, `quote`, `stat`, `og` | LinkedIn 1200x627 and 1080x1080, X 1600x900, Instagram 1080x1080 and 1080x1350, OG 1200x630 |
| `chart` | `default` | Standalone chart export (SVG and PNG) for the site and decks |

CI renders every golden spec on every template or renderer change and fails the PR when the PDF page count, the `checks.json` status set, or the first-page pixel diff (threshold 0.5 % of pixels) changes without the golden being updated in the same PR. Template changes are runner PRs against `axle` reviewed against the golden renders; personas never edit a template. A spoke may add tenant templates under `collateral/templates/` in its content repo behind a reviewed allowance, the same way `site/components/**` is handled, in a later phase (O5).

### 3.6 Check suite (`checks.json`)

Each check yields `pass | warn | fail` with evidence (page or slide, element, measured value). A `fail` blocks publish; a `warn` is shown on the card for the critic.

| Check | Method |
|---|---|
| `fonts-embedded` | `pdffonts`: every font embedded and in the brand kit's family list |
| `pages` | `pdfinfo` page count equals `expected_pages` when set; onepager = 1; deck slide count within the template's range |
| `overflow` | Typst layout: the template wraps every content region in a labelled `box`; `typst query` returns the region metadata, and the template records overflow by measuring content against the region and emitting a `<overflow>` label the query reads. Diagram labels: D2 SVG text bounding boxes inside their node boxes |
| `empty-bottom` | First-page-per-section PNG scan: last non-background row versus page height, threshold 18 %, exempt before openers |
| `bleed` | `print` variant: background paint present at the bleed edge on cover and full-bleed pages (PNG edge sampling) |
| `contrast` | Static, at brand kit validation: every text/background token pair the template declares meets `rules.minContrast`; the template may not use pairs outside its declaration, so per-render sampling is unnecessary |
| `font-size` | Static per template and brand `type.min` sizes; the template asserts them at compile time via the brand dictionary |
| `images` | Effective DPI at placed size (≥ 200 print, ≥ 144 screen); alt text present on every figure |
| `links` | HTTP 2xx or 3xx for external links (renderer egress through the platform allowlist; failures are `warn`), internal anchors resolve |
| `chart-palette` | Categorical hues in the brand's fixed order; the dataviz `validate_palette` rules on light and dark surfaces |
| `pdf-meta` | Title, language, PDF/A-2b when `variants` includes `archive` (Typst `--pdf-standard a-2b`) |
| `size` | File size limits by kind (social ≤ 5 MB, report ≤ 25 MB) |

### 3.7 Tool surface (`services/mcp/pageforge/tools.yaml`)

Scaffolded from `services/mcp/planka` per `docs/runbooks/mcp-server-porting.md`: tenant from the gateway's signed `X-Axle-Tenant` header, persona from `X-Axle-Persona`, no tenant credentials (the server calls the tenant's renderer, which holds the tenant identity), `pageforge_status` as the canary smoke tool, one JSON audit line per mutation.

| Tool | Tier | Purpose |
|---|---|---|
| `pageforge_status` | read | Renderer health, template and brand kit versions |
| `pageforge_list_templates` | read | Families, templates, block schemas, golden preview |
| `pageforge_get_brand_kit` | read | Resolved brand kit and validation report |
| `pageforge_list_assets`, `pageforge_get_asset` | read | Versions, checks, publish state |
| `pageforge_preview` | read | Page or slide PNGs of a version returned as MCP image content (the critic grades what it opened; no links to drift) |
| `pageforge_render` | write | Spec plus data files -> new version with checks summary; `kind: typst|svg` denied unless the persona is a runner identity |
| `pageforge_check` | read | Re-run the check suite on a version |
| `pageforge_export` | write | `pptx`, `print`, social size set for a version |
| `pageforge_publish` | destructive | Copy a version to `published/<asset>/`; requires the gateway approval record (P3; until then answers 403 `approval_required` and the human publishes in Pulse) |
| `pageforge_delete_asset` | destructive | Trash an asset (retained 30 days) |

Network: `platformNetwork.egress.toTenantNamespaces` entry in the fleet's `bootstrap/values/axle-platform.yaml` for `mcp-pageforge` to port 8080 of `pageforge-render`; the module chart admits ingress from that label. Registration per tenant in `hub/values.yaml` `mcp.servers.pageforge` and `governedGateway.tenants.<slug>.servers`, exactly as for `planka`.

### 3.8 Pulse integration

Pulse is the human surface and nothing else. Changes to `services/pulse`:

- **Gate on the module, not a flag.** The PageForge page renders when `pageforge` is in `PULSE_MODULES` and `PULSE_ASSETS_BUCKET` is set; `featureFlags.pageforge` and `PAGEFORGE_PDF_URL` are removed from the image, `schemas/pulse-config.json` gains `buckets.assets`, and `charts/axle-spoke` renders `PULSE_ASSETS_BUCKET` from `pulse.config.assetsBucket`. The nav item stays in the console group under the label PageForge.
- **Read-only browser.** List assets by kind with publish state, open a version (page PNGs from the bucket, `checks.json` rendered as a checklist, manifest), download PDF, print PDF, PPTX and PNGs, compare two versions side by side. Admins (`pulse-admins`) get a Publish button that calls the renderer's `/publish` with the Pulse identity (P1 human gate). No upload, rename, move, folder, brand-kit or HTML preview routes remain.
- **Legacy documents.** The `legacy/` prefix of the assets bucket (section 5) lists under a "Legacy documents" heading with download of the archived HTML and cached PDF; nothing renders them.

The `documents/` prefix of the docs bucket is untouched by anything PageForge from P1 onward, and the docs module's data contract keeps its statement that `documents/` is the documentation source only.

### 3.9 Identity, network, data

- Renderer runs as `ServiceAccount/module-pageforge` with Workload Identity to the tenant GSA (Terraform `identities` standard binding `spoke-<slug>/module-pageforge`, the same shape as other modules); `roles/storage.objectAdmin` on the tenant assets bucket only; `roles/storage.objectViewer` on the dashboards bucket for `brand/`. No Kubernetes SA token, no Secret Manager access, no database.
- Pulse already runs with the tenant identity in `metadata` mode and gains read on the assets bucket through the tenant GSA.
- `mcp-pageforge` holds no bucket credentials; it proxies to the tenant's renderer and passes through image bytes for `pageforge_preview`.
- Assets bucket: CMEK, uniform access, versioning, public access prevention enforced, like every tenant bucket in the storage module. Prefixes `collateral/` (tenant-data), `published/` (tenant-data; stable URLs served through Pulse and, for site media, copied by the site module's publish flow), `legacy/` (tenant-data, read-only), `media/` (owned by the site module's contract when it adopts the bucket).
- Backup: bucket versioning plus the storage module's lifecycle; the module declares `backup: none` and `restore: none` (rendered outputs are reproducible from spec, brand generation and renderer digest; the specs live in the content repo or the version folder).
- Disable retains everything; uninstall follows M6 with `retainDataUntil` and a platform Job that deletes `collateral/` and `published/` after the date, never `legacy/` or `media/`.

---

## 4. Verification

Module verify suite (`verify/verify.sh`, PostSync Job, and M10): renderer `/readyz` 200 with the tenant brand kit validated; golden `report/brief` renders from the module's neutral brand kit and passes every check; `pageforge_status` and `pageforge_list_templates` through the governed gateway as the spoke answer 200 with `decision: allow`; `pageforge_publish` from a persona answers 403 `approval_required`; nothing under the docs bucket `documents/` prefix was written during the suite. Chart tests: schema validation of manifest and contract, image pins agree, active, disabled and uninstall renders, admission contracts. Image CI: golden renders with pixel diff, `npm test` for the render server, `pdffonts` on every golden output shows only brand fonts.

---

## 5. Migration and retirement

1. **Legacy documents**: a one-time `module-tools` Job per opted-in spoke copies `documents/**.html`, their `assets/`, and `pdf-cache/*.pdf` from the docs bucket to `legacy/<original path>` in the assets bucket, writes an index, and leaves the docs bucket untouched until the fleet PR that removes the `documents/` HTML (hub-admin-approved per spoke, since the docs builder currently copies everything under that prefix into the site build). The exemplar spoke's brochure trail and the designer seat's canon packs are archived the same way from the migration export, as reference material for the golden set.
2. **Pulse**: delete `app/api/pageforge/{upload,rename,move,folders,documents,brand-kits,pdf,png}`, `lib/pageforge/{inline,pdf-cache,raster-pdf,storage}.ts` and their tests, the `mupdf` dependency, `featureFlags.pageforge`, `PAGEFORGE_PDF_URL`; add the asset browser. The `cloudbuild.yaml` layering step gains `app/api/pageforge/upload` to the forbidden-paths list so the write routes cannot return.
3. **Legacy services**: the Cloud Run `pageforge-pdf` Gotenberg service and its OIDC audience are retired with the legacy project.
4. **Skills and packs** (team PRD): `client-pageforge`, `spoke-pageforge`, `report-builder` deleted from the packs; the five lifecycle skills replace them.
5. **Platform PRD**: 14.2 data-class row becomes "PageForge | none | none | tenant assets bucket | none"; 22.1 row becomes "PageForge assets | Tenant | Tenant assets bucket | Bucket versioning".

---

## 6. Non-goals (v1)

A WYSIWYG editor; motion decks, video export and the continuous-scene player (the legacy `pageforge.motion.v0`); generative imagery as a module capability; live charts inside collateral (charts are static exports; live charts stay in Pulse dashboards); tenant-uploaded templates before O5; direct posting to social networks or the blog (publish destinations are the assets bucket and the site module's media lane).

---

## 7. Rollout and cost

### 7.1 Phases

| Phase | Scope | Exit |
|---|---|---|
| **P0 spike** (one week, bounded per workflow PRD D5) | Example `brand.json` v2 with Manrope files; one `report/brief` template in Typst; the AI Control Plane brochure v3 content as a spec; render screen and print variants; `pdffonts`, page count, bleed and empty-bottom checks; side-by-side with the legacy `brochure-v6.pdf` | Hub admin compares the two PDFs on the EPIC card; D2 confirmed or reversed; this PRD revised; plan written |
| **P1 module** | `modules/pageforge` package (manifest, contract, chart, image, verify), Terraform `assets` purpose plus identity bindings (hub admin applies), `brand-kit.v2` schema and content-repo CI, templates `report/brief`, `onepager/product`, `diagram/architecture`, `social/announcement`, `social/og`, golden renders in CI, render server with `/render`, `/check`, `/assets`, Pulse asset browser with human Publish, legacy archive Job | Installed on the example spoke by fleet PR; verify suite green; a runner renders the brochure through the renderer from a spec; Pulse shows it with checks |
| **P2 tool surface** | `services/mcp/pageforge` with the read tools and `pageforge_render`, `pageforge_preview` as image content, `pageforge_export`; hub registration; canary smoke from the spoke gateway | A persona on the example spoke renders a one-pager through the governed gateway; `decision: allow` in the gateway audit; publish answers 403 |
| **P3 formats and publish** | Deck templates plus PPTX export, remaining social sizes, `chart/default`, `print` variant on every report template, PDF/A `archive` variant, `pageforge_publish` behind the Control API approval record tied to a Human Review card | Every v1 family has a golden; publish from a persona completes only with an approval id |
| **P4 canary and stable** | Opt in the roster canary named by ADR-017 with a demo brand kit; soak; promote the module to `stable`; catalog entry in Pulse (M12). The dated ADR-007 opt-in is historical; superseded by ADR-017 | Verify suite green on two spokes for two weeks; `channel: stable` |
| **P5 retirement** | Delete the Pulse write and render routes, `featureFlags.pageforge`, `PAGEFORGE_PDF_URL`, `brand-kits/*.css`; remove `documents/**.html` from opted-in spokes' docs buckets by fleet PR; amend the platform PRD rows | Layering step forbids the old paths; changelog |

The team PRD's lifecycle skills are written against the P2 tool surface and piloted in its own phases; the pilot's three assets exercise P1-P3 here.

### 7.2 Verification per phase

P0: the four checks on the brochure PDF plus a human look. P1: chart tests, golden CI, module verify suite, `documents/` untouched assertion. P2: porting runbook section 4 canary procedure. P3: golden per family, publish denial and approval drill. P4: two-week soak on two spokes.

### 7.3 Cost

| Kind | Estimate | Basis |
|---|---|---|
| Development | 25-30 runner cards (P0 3, P1 10-12, P2 5, P3 6, P4 1, P5 2) at the measured USD 5-25 per card: about USD 300-500; plus 6-8 human hours (Terraform apply for the bucket and bindings, fleet PRs, font licence check, the P0 comparison, gate reviews) | Card costs measured on the hub board (C60-C63 about USD 22 for four cards); comparable module work in `docs/status/2026-09-21-modules-rag-docs-books.md` |
| Run per opted-in spoke | USD 10-15 per month: `pageforge-render` at 250m CPU / 512Mi requests on the spoke node pool (Typst is a single static binary; a 20-page compile is sub-second), assets bucket storage and egress under USD 3, share of the hub `mcp-pageforge` under USD 2 | GKE Autopilot-equivalent pricing; the parent PRD's USD 30-45 assumed a Chromium renderer at 1 vCPU / 2 GiB |
| Per asset LLM spend | Unchanged from the parent PRD's estimate (USD 1-3 for a social image or diagram, USD 8-20 for a report or deck), set by the team PRD's topology; the renderer adds no model calls | |
| Cost avoided | Gotenberg Cloud Run and its OIDC path; PNG raster in the Pulse process (the legacy OOM); a browser image and its CVE stream | |

---

## 8. Open questions for the owner (decide on the EPIC card)

| ID | Question | Proposed default |
|---|---|---|
| O1 | **Engine.** Confirm Typst for every PDF and raster output (D2), or keep Chromium plus Paged.js as the parent PRD proposed? The P0 spike produces the evidence | Typst; reversible after P0 |
| O2 | **Assets bucket** as a new tenant bucket purpose shared with the site module's media lane (D3), or a prefix in the docs bucket? | New bucket; one Terraform apply |
| O3 | **Fonts and licences.** Open fonts baked into the image (Manrope, Inter, Source Serif 4, IBM Plex, JetBrains Mono; all OFL) plus tenant `.otf`/`.ttf` in `brand/fonts/` with a licence attestation field, or open fonts only? | Both, with attestation |
| O4 | **PPTX** in P3 as proposed, or must decks ship editable from P1? Sales asks for editable decks | P3 |
| O5 | **Tenant templates.** Allow `collateral/templates/` in the tenant content repo behind a reviewed allowance in a later phase, or module templates only? | Later phase, after `stable` |
| O6 | **Pulse browser scope in P1**: list, preview, download, checks and Publish as proposed, or defer Publish to P3 and keep P1 read-only? | As proposed; the human gate needs a button somewhere |
| O7 | **Renderer placement**: per spoke (D4) or one hub renderer? | Per spoke |
| O8 | **Legacy HTML removal** from the docs buckets: fleet PR per spoke after archive, or leave the HTML in place indefinitely? The example spoke is the only spoke with documents | Remove after archive, example spoke first |

---

## 9. Recommendations, ranked

1. **Run the one-week spike before anything else.** One template, one real brochure, two PDFs side by side. It settles the engine, tests fonts and print on real content, and gives the owner something to approve rather than a plan to read.
2. **Make the spec the only persona input.** This is the single change that removes the 6,587-line skill, the per-asset layout thrash and most critic cycles.
3. **Validate the brand kit, not the render.** Contrast, sizes and logo variants are properties of the brand kit and the template declaration; check them once at load and in content-repo CI.
4. **Keep Pulse thin.** A read-only browser and one Publish button. Every write path in the current Pulse PageForge is deleted.
5. **Return previews as image content.** The critic grades the pixels it was handed, tied to a version id; pin drift cannot recur and no signing keys enter the spoke.
6. **Separate the store from day one.** The docs bucket confusion is a latent way to publish drafts on a documentation site; the assets bucket ends it.
7. **Sequence the team PRD behind P2.** Skills are written against the tool surface; the roster, board and card templates need no renderer and can be drafted in parallel.

---

## Appendix A. Manifests

### A.1 `module.yaml` (sketch)

```yaml
apiVersion: axle.dev/v1alpha1
kind: Module
metadata:
  name: pageforge
  displayName: PageForge (collateral renderer)
  category: documents
  description: >-
    Renders customer-ready collateral (reports, one-pagers, decks, diagrams, social images) from a
    collateral spec and the tenant brand kit with Typst, D2 and Vega-Lite; stores versioned assets with
    machine check reports in the tenant assets bucket; agents reach it only through mcp-pageforge; Pulse
    is the human browser and publish gate. No public hostname.
  upstream: https://github.com/typst/typst
  license: Apache-2.0 (Typst); MPL-2.0 (D2); BSD-3 (vl-convert); MIT (pptxgenjs); OFL (fonts)
spec:
  chart: { name: module-pageforge, path: chart }
  images:
    - { name: pageforge-render, version: "0.1.0 (typst 0.13, d2 0.7, vl-convert 1.x)", ref: <digest>, valuesKey: render.image }
    - { name: module-tools, version: alpine-3.22, ref: <digest>, valuesKey: tools.image }
  dataContract: data-contract.yaml
  hostname: { prefix: pageforge }        # required by the schema; the chart renders no HTTPRoute (values ingress.enabled: false)
  sso: { mode: none, clientId: pageforge, redirectPath: / }
  agentToolSurface:
    type: mcp-server
    server: pageforge
    status: pending-port
    upstreamPort: 8080
    notes: mcp-pageforge holds no credentials; it calls the tenant's pageforge-render through platformNetwork.egress.toTenantNamespaces.
  lifecycle:
    install: { kind: fleet-pr, description: "Add {name: pageforge, enabled: true, values: {assets.bucket, brand.bucket, tools.image}} to spokes/<slug>/modules.yaml; set pulse.config.assetsBucket in pulse-values.yaml" }
    upgrade:
      migrationsReversible: true
      requiresHubAdminApproval: false
      preSyncBackup: { kind: none, description: Rendered outputs are reproducible; the bucket is versioned }
      migration: { kind: none, description: Stateless renderer }
      postSyncVerify: { kind: argo-postsync-job, template: templates/hook-verify.yaml, script: verify/verify.sh }
      rollback: { kind: fleet-pr, description: Revert the pin; versions rendered by the newer image stay readable }
    backup: { kind: none }
    restore: { kind: none }
    disable: { kind: values, description: Scales the renderer to zero; bucket content stays; Pulse hides the page }
    uninstall: { kind: platform-job, description: retainDataUntil then delete collateral/ and published/; legacy/ and media/ stay }
  verification:
    suite: verify/verify.sh
    checks: [renderer ready with validated brand kit, golden report renders and passes checks, gateway tool smoke, publish denied without approval, docs bucket untouched]
  compatibility: { axle: ">=0.0.0-dev", kubernetes: ">=1.30.0" }
  profiles: [lite, standard, regulated]
  channel: candidate
```

The schema requires `hostname.prefix` and `sso`; a `sso.mode: none` module with `ingress.enabled: false` is the first of its kind and needs a one-line allowance in `schemas/module.schema.json` tests if the chart test asserts an HTTPRoute for every module (to confirm in P1).

### A.2 `data-contract.yaml` (sketch)

```yaml
apiVersion: axle.dev/v1alpha1
kind: DataContract
metadata: { module: pageforge }
spec:
  resources:
    - id: collateral
      kind: bucket
      name: "<project>-{slug}-assets (prefixes collateral/, published/)"
      class: tenant-data
      description: Versioned renders (spec, Typst source, PDF, PPTX, PNGs, checks, manifest) and the published copies. Written by pageforge-render as the tenant identity; read by Pulse and mcp-pageforge.
      backup: { method: gcs-versioning, note: "Bucket versioning in Terraform; outputs are reproducible from spec + brand generation + renderer digest" }
      restore: { method: none, note: "Re-render" }
      onDisable: retain
      onUninstall: retain-until-date-then-platform-job
    - id: legacy
      kind: bucket
      name: "<project>-{slug}-assets (prefix legacy/)"
      class: tenant-data
      description: One-time archive of the legacy PageForge HTML documents and cached PDFs. Read-only after the archive Job.
      backup: { method: gcs-versioning }
      restore: { method: none }
      onDisable: retain
      onUninstall: retain-forever
    - id: brand
      kind: bucket
      name: "<project>-{slug}-dashboards (prefix brand/)"
      class: tenant-data
      description: The tenant brand kit (brand.json v2, logos, fonts) published by the content repo. Read at render time; never written by this module.
      backup: { method: gcs-versioning, note: "Content repo is the source of truth" }
      restore: { method: none }
      onDisable: retain
      onUninstall: retain-forever
  backupBucket: { purpose: backups, prefix: "{slug}/modules/pageforge" }
  retention:
    preUpgradeBackups: none (stateless renderer; bucket versioned)
    uninstall: retainDataUntil from the fleet PR, then a platform Job deletes collateral/ and published/
  costAttribution: { labels: { axle.dev/module: pageforge } }
```

### A.3 Fleet opt-in

```yaml
# spokes/<slug>/modules.yaml
modules:
  - name: pageforge
    enabled: true
    values:
      assets: { bucket: <project>-<slug>-assets }
      brand: { bucket: <project>-<slug>-dashboards }
      tools: { image: <module-tools digest> }
# spokes/<slug>/pulse-values.yaml
pulse:
  config:
    assetsBucket: <project>-<slug>-assets
```

### A.4 Sources

- `docs/prd/pageforge-collateral-prd.md`: legacy assessment, line-cited into the legacy skill and Pulse code; sections carried forward here
- `docs/prd/axle-platform-prd.md` 14.2 (M1-M12, data-class table), 22.1; `docs/adr/ADR-004-package-types.md`
- `docs/runbooks/module-authoring.md` (package layout, composition, chart contract, hooks), `docs/runbooks/mcp-server-porting.md` (tool surface pattern, tiers, network, canary)
- `services/pulse/{README.md, lib/nav.ts, lib/pageforge/*, app/api/pageforge/**}`, `schemas/pulse-config.json`, `charts/axle-spoke/{values.yaml, templates/pulse.yaml}`: the current surface
- `modules/{docs,site}/module.yaml`, `modules/docs/data-contract.yaml`: manifest and contract conventions
- `services/mcp/planka/{tools.yaml, src/tenant-header.ts, src/tenants.ts}`: MCP server scaffold
- `terraform/gcp/modules/{storage,identities}/main.tf`: tenant bucket purposes and standard Workload Identity bindings
- `docs/plan/site-module-plan.md` section 3: media lane and `brand.json` tokens the site builder reuses
- `your-org-fleet:spokes/*/pulse-values.yaml`: `pageforge: false` on all spokes
- `docs/plan/platform-improvement-backlog.md` M1, row 35-36: module-or-feature question, Motion Deck obsolete
- Typst documentation (`typst compile` flags `--font-path`, `--format png`, `--ppi`, `--pdf-standard a-2b`; `typst query`); D2 and vl-convert CLIs

## Changelog

- 2026-09-23 — v0.1 draft, split from `pageforge-collateral-prd.md` at the owner's request (technical PRD separate from the team, skills and workflow PRD); engine decision Typst pending the P0 spike.
