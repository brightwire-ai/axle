# Fleet rendering (Mermaid images, HTML-to-PDF, visual-check rasters): product requirements

<!--
Template: docs/templates/prd-template.md. A PRD says what and why; the implementation plan
(docs/templates/plan-template.md) says how. Every factual claim about the current state carries a
source. Planned things are labelled planned. No secret values, hostnames, addresses, bucket or
project names, digests or tenant business content.
-->

| Field | Value |
|---|---|
| Status | approved by Casey on 2026-10-28 (Hub Mattermost `#modules`: "proceed with your recommendations"; v0.3). v0.5 records the critic review and factual corrections only; no decision changed |
| Author | Cloud agent (Claude Fable 5) with Casey |
| Critic | Claude Opus 5.5 (Claude Code, hub-admin session), 2026-11-02. Verdict: **approve with changes**. P1 and the shared-service direction stand; P2 needs a spoke transport and an artifact handoff the PRD did not specify; **P4 is blocked as written**: the Akaunting wrapper cannot call the hub service without new work (findings in `docs/plan/fleet-rendering-plan.md` section 1) |
| Plan | `docs/plan/fleet-rendering-plan.md` (P2-P5 and the hub persona tool; written 2026-11-02 after P1 shipped) |
| Date | 2026-10-28 |
| Origin | Casey, Hub Mattermost `#modules`: embed rendered Mermaid images into Google Docs, Word and websites; "I thought we had this functionality already … a version of it in the legacy GCP project"; a global mermaid skill; a visual check by the authoring agent before embedding. Scope addition same thread: fold accounting-module PDF rendering in and evaluate one shared fleet rendering service against separate renderers |
| Cost estimate | dev: ~USD 350-550 LLM/runner spend + 6-8 human hours · run: ~USD 10-20/month fleet-wide (section 9) |

## 1. Problem and goals

Three rendering needs, no live renderer:

1. **Diagrams as images.** Agents across the fleet author Mermaid constantly — the skill is bound
   to the hub engineering seat, every spoke engineering seat, and marketing personas
   (`your-org/packs-repo:hub/pack.yaml`, `spoke-base/defaults/agents.local.json5`). Diagrams
   render only where a Markdown viewer runs mermaid.js client-side (Docusaurus wiki, Mattermost).
   The moment a diagram needs to be an **image** — a Google Doc, a Word document, an Astro spoke
   website page — there is no path: the global skill instructs agents to deliver fenced source
   plus an apology (`agent-packs:spoke-base/skills/mermaid/SKILL.md`: "Do NOT promise a rendered
   PNG or SVG on a spoke").
2. **Accounting PDFs.** The Akaunting module's invoices and bills render through PHP DomPDF.
   The image carries a Gotenberg-backed engine (carried over from the legacy spokes, where it ran
   against a shared Cloud Run Gotenberg), but no Axle chart deploys a Gotenberg or sets the engine
   env vars, so the better engine is dormant (section 2).
3. **Quality.** Raw Mermaid output is frequently not good enough — crossed edges, overlapping
   nodes, clipped labels. Casey's standing doctrine from the website work applies here: agents
   visually inspect their own rendered output and fix it before any human sees it
   (`docs/prd/pulse-website-review-prd.md` v0.5, S5/S10).

Casey's memory is confirmed by the inventory: the legacy GCP project had **both** halves of this —
a seed-skill `render.sh` with vendored `mermaid-cli` (dropped at pack migration: no exec, no npm
egress on spokes), and a **shared Gotenberg 8 service on Cloud Run** ("Shared Gotenberg service
for PageForge server-side PDF export across all spokes", also serving Akaunting invoices on three
spokes). Neither was carried to Axle. The platform owes the fleet a governed replacement, and the
legacy shared service is direct evidence that the hub-hosted shape worked.

| Goal | Evidence of success |
|---|---|
| G1 An agent can turn Mermaid source into a themed SVG and PNG through one governed tool, on any spoke and the hub, with no exec and no npm egress | `diagram_render` callable from a spoke persona; audit event per render; zero `npx`/`mmdc` in any skill |
| G2 The rendered image lands in Google Docs, Word (docx), and spoke websites through existing integration surfaces | A drill produces one Google Doc, one docx in SharePoint, and one published dev-site page, each with the same embedded diagram |
| G3 No diagram is embedded without a passed visual check | The render tool returns the raster to the calling agent; the skill mandates the inspect-revise loop with a retry cap; QA verdict recorded on the card/thread, mirroring `pulse-website-review-prd.md` S10 |
| G4 One global skill covers authoring, rendering, the visual check, and per-destination embedding | `agent-packs` `mermaid` skill v2 (Appendix A) shipped in spoke-base and hub packs; eval fixture updated |
| G5 Rendering is sandboxed and cannot fetch untrusted content | Renderer NetworkPolicy denies all egress; mermaid `securityLevel: strict`; caller-inlined assets for HTML; verified in service tests |
| G6 Akaunting invoices/bills can render through real Chromium again, per tenant opt-in, with automatic DomPDF fallback preserved | On a canary spoke with the flag flipped, an invoice PDF renders via the fleet service; disabling the service restores DomPDF with no user-facing failure |
| G7 One renderer to patch, not N | Exactly one Chromium-bearing rendering deployment in the fleet (plus the existing per-spoke gateway browsers, which this PRD does not change) |

## 2. Current state (verified)

Inventory performed 2026-10-28 across every repo reachable from this environment: `axle` (local
checkout, `main` @ `04281fd5`) and, through the operator MCP repo allowlist, `agent-packs`
(`main` @ `61a68f9`), `your-org-fleet` (`main` @ `eaa64e4`), `axle-docs`, `your-org-content`,
`agent-first-site-platform`, `gcp-admin-docs` (`main` @ `0ea813b`), `infra-config` (`main` @
`1bb9cfe`), `pulse`, and the tenant content / ghost-theme / pulse-docs repos. Searched for:
`mermaid`, `mmdc`, `mermaid-cli`, `kroki`, `puppeteer`, `diagram-maker`, `render.sh`, `gotenberg`,
`dompdf`, `pdf`, doc-embedding code.

### 2.1 Mermaid and diagram rendering

| Area | Today | Live/legacy/dead | Source |
|---|---|---|---|
| Global mermaid skill | Authoring doctrine only (diagram-type choice, style rules, anti-patterns, fence shape). Explicitly refuses to render: "no shell and no renderer" on spokes; tells agents to ask for "the diagram-render tool (a governed MCP tool, when the platform ships it)". Bound in hub and spoke-base packs and persona seats; eval fixture exists | Live | `your-org/packs-repo:spoke-base/skills/mermaid/SKILL.md` (blob `b990cbb`); `spoke-base/pack.yaml`; `hub/pack.yaml`; `spoke-base/fixtures/mermaid.eval.yaml` |
| Legacy render script | The seed-tier `mermaid` skill carried `scripts/render.sh` plus a vendored 475 MB `mermaid-cli` `node_modules`. Both were **dropped at pack time**: "`mermaid` ships doctrine only: `scripts/render.sh` and the vendored `mermaid-cli` were dropped (no exec, no npm egress on spokes)" | Dead (removed by decision) | `brightwire-ai/axle:docs/plan/skill-triage-2026-09-20.md` (sections 2.2, 3, appendix) |
| Legacy seed repo itself | `your-org/openclaw-seed` (and `gcp-admin-portal`) are outside the repo allowlist, HTTP 403. The render.sh bytes are **not reachable from any repo this inventory could read**; the triage doc is the only evidence of its existence | Unreachable | `brightwire-ai/axle:docs/plans/pageforge-migration-audit.md` ("How this was checked") |
| Legacy GCP docs-site rendering | Client-side only: `@docusaurus/theme-mermaid`, fenced blocks, policy "no mermaid.ai API key, no SaaS editor". No image-export pipeline | Legacy (pattern carried forward) | `your-org/gcp-admin-docs:docs/architecture/mermaid-diagrams.md`; `docusaurus.config.js` |
| Axle wiki/docs module | Same client-side pattern: `markdown: { mermaid: true }` + `@docusaurus/theme-mermaid` 3.10.1 (mermaid 12; `@mermaid-js/layout-elk` optional peer, not installed). No image artifact | Live | `brightwire-ai/axle:modules/docs/image/site/docusaurus.config.js`, `package.json` |
| Spoke websites (site module, Astro + MDX kit) | **No Mermaid support** — a fenced block in page MDX ships as a code block. `media/**` accepts images/svg/pdf/fonts, so a *pre-rendered* SVG can be committed and referenced today | Live (gap) | `brightwire-ai/axle:services/site-builder/README.md` (overlay table); grep of `services/site-builder`, `modules/site`: zero mermaid hits |
| Hand-built SVG fallback | `marketing-diagram-svg`: 1056-line local SVG kit with selftest, shipped in the marketing pack; explicitly "**Not** a replacement for **mermaid**" | Live | `your-org/packs-repo:departments/marketing/skills/marketing-diagram-svg/SKILL.md` |
| mmdc / kroki / puppeteer diagram code | **Zero hits** in every reachable repo. The only "Mermaid/PNG" phrase is an interim-content note in the site-platform content pack | Nothing exists | org-wide `repos_search`, 2026-10-28 |

### 2.2 PDF rendering

| Area | Today | Live/legacy/dead | Source |
|---|---|---|---|
| Legacy shared PDF service (the hub service Casey remembers) | **Gotenberg 8 / Chromium on Cloud Run**, "Shared Gotenberg service for PageForge server-side PDF export across all spokes", internal ingress over the VPC; the legacy egress proxy allowlisted it for agent PDF export ("2026-07-28: agent PDF export timed out / 403 without this — pf-pdf.mjs + Pulse PDF") | Legacy (GCP project; not carried to Axle) | `your-org/infra-config:cloudrun/pageforge-pdf.md`; `k8s/platform/egress-proxy.yaml` |
| Legacy Akaunting PDF engine | The `akaunting-sso` image overlays DomPDF with a Gotenberg-backed wrapper at the `dompdf.wrapper` DI chokepoint; `AKAUNTING_PDF_ENGINE: "gotenberg"` was set on the legacy brightwire spoke, pointing at the shared Cloud Run service, with automatic DomPDF fallback on any error. The image (tag `…-gotenberg-pdf-2`) ran on three legacy spokes (brightwire, tenant-c, tenant-d) | Legacy (live on legacy spokes at inventory time) | `your-org/infra-config:docker/akaunting-sso/{gotenberg-pdf.php,gotenberg-pdf-wrapper.php,patch-app-config-gotenberg.php}`, `k8s/brightwire/akaunting.yaml`; `your-org/fleet-repo:docs/migration/inventory-{brightwire,tenant-c,tenant-d}.md` |
| Akaunting on Axle | The module image **carries the Gotenberg patches forward** (`GotenbergPdfProvider`, wrapper with engine flag and fallback; "pf-pdf.mjs technique, translated to PHP/curl"). But no Axle chart deploys a Gotenberg and nothing sets `AKAUNTING_PDF_ENGINE` / `AKAUNTING_PDF_GOTENBERG_URL`, so the engine defaults to `dompdf` and every invoice/bill renders in-process via DomPDF. Generated PDFs land on the module's tenant PVC per its data contract | Live, Gotenberg path dormant | `brightwire-ai/axle:modules/akaunting/image/Dockerfile` (patch COPY lines), `image/patches/gotenberg-pdf-wrapper.php`; grep of `modules/akaunting/chart`, `charts/`, `fleet-template/`: zero gotenberg hits; `modules/akaunting/data-contract.yaml` |
| Pulse PageForge PDF | The Pulse image in this repo still ships the legacy PDF path (`lib/pageforge/inline.ts` caller-side asset inlining, `pdf-cache.ts`, `raster-pdf.ts` mupdf-WASM PDF→PNG) behind `featureFlags.pageforge` (off everywhere); `PAGEFORGE_PDF_URL` is absent from the schema and every chart, so the route answers **501** on Axle | Live code, dead path | `brightwire-ai/axle:services/pulse/lib/pageforge/`, `docs/prd/pageforge-module-prd.md` section 2; `docs/plans/pageforge-migration-audit.md` |
| PageForge module renderer | Planned only. Collateral PRD specified a spoke-namespace renderer (D2 + Mermaid CLI + resvg, bbox checks); the module PRD moved the engine to Typst ("No browser is anywhere in the pipeline"). Audit 2026-10-27: no `modules/pageforge` exists | Planned, not built | `docs/prd/pageforge-collateral-prd.md`; `docs/prd/pageforge-module-prd.md`; `docs/plans/pageforge-migration-audit.md` |
| PDF reading/rasterizing (for checks) | `mcp-sharepoint` already rasterizes PDF pages to PNG strips (≤1200 px longest side) and returns them as MCP image content so the model can look at them — the exact mechanism the visual check needs | Live | `brightwire-ai/axle:services/mcp/sharepoint/src/document.ts` (`PageImagesResult`, gateway cap comment) |

### 2.3 Screenshots and visual QA substrate

| Area | Today | Live/legacy/dead | Source |
|---|---|---|---|
| Per-spoke headless browser | `browser-image`: Chromium sidecar container in the gateway pod for the OpenClaw `browser` tool — navigation, screenshots, PDFs of public pages; strict SSRF policy; all egress through the tenant proxy; no Chromium sandbox on Autopilot (container boundary is the isolation) | Live (site spokes) | `brightwire-ai/axle:services/browser-image/README.md`; `docs/prd/pulse-website-review-prd.md` S5 |
| Site render | `GET /api/tenants/:slug/site-render` renders a tenant dev/prod page **through that tenant's own gateway Chromium** via the sidecar's `GET /render`, returns PNG + title + console errors; audited `site.rendered`, image never stored. Reachability is network position (in-cluster dev host, SSO never involved) | Live | `brightwire-ai/axle:services/control-api/src/siterender.js`; an earlier pull request |
| Visual-QA doctrine | Casey 2026-09-29: agents must read the dev site and take screenshots "because visual inspection is part of the quality-control and review loop"; S10 names the screenshot-inspect-fix-forward topology | Live doctrine | `docs/prd/pulse-website-review-prd.md` ("Origin", S5, S10, v0.5 changelog) |
| Gateway image | Chromium/Playwright, ImageMagick, PyMuPDF, cairosvg **not carried over** from the legacy gateway image: "Browser automation and document rendering return, if at all, as MCP servers hub-side" | Removed, direction stated | `brightwire-ai/axle:services/gateway-image/README.md` |
| Runner image | Node 24 + git + gh, deliberately **no npm dependencies**, read-only root; runtime npm installs unsupported | Live constraint | `brightwire-ai/axle:services/runner/README.md` |

### 2.4 Document-embedding surfaces

| Area | Today | Live/legacy/dead | Source |
|---|---|---|---|
| Google Docs writing | `mcp-gdrive` renders Markdown into Docs `batchUpdate`; **images are explicitly not rendered** — `![alt](url)` degrades to a link ("images are not rendered yet; the image became a link"). The parity plan deferred "images, headers, footers, logos and Mermaid" | Live (gap by design, deferral on record) | `brightwire-ai/axle:services/mcp/gdrive/src/docs-markdown.ts` (~line 220); `docs/plan/google-workspace-parity-plan.md` GW-D5 |
| Word writing | Two live paths that already take images: (a) `word-docs` stdlib-OOXML `write_docx.py` ("headings, lists, tables, **images**"; `requires: exec` — office group); (b) `office_document_save` runs the packaged writers server-side and uploads through the governed SharePoint connection; plus `sharepoint_upload_file` for raw base64 OOXML/binary | Live | `your-org/packs-repo:spoke-base/groups/office/skills/word-docs/`, `spoke-base/skills/office-documents/SKILL.md`; `brightwire-ai/axle:services/mcp/sharepoint/src/upload.ts` |

**Plain statement on the legacy versions:** both legacy renderers are confirmed. The Mermaid one
(`render.sh` + vendored mermaid-cli in the seed skill) is in the unreachable `openclaw-seed` repo
and was removed from packs on purpose. The PDF one (shared Gotenberg on Cloud Run) is documented
in reachable `infra-config` with its Akaunting and PageForge consumers, and was simply never
rebuilt on Axle — the Akaunting client half was carried into this repo and is dormant. Nothing
else (Kroki, a hub renderer, mmdc anywhere) was found. There is no live diagram-to-image or
HTML-to-PDF-via-Chromium capability in the Axle fleet today.

### 2.5 State after phase 1 (critic check, 2026-11-02)

The tables above are the 2026-10-28 inventory. Since then phase 1 shipped:

| Area | Today | Source |
|---|---|---|
| Hub render service | render-api + Gotenberg 8.39 (`-chromium`) as one Cloud Run service, minimum instances 0, internal ingress, the Control API service account the only invoker, container egress denied by firewall | `brightwire-ai/axle#1132`, fixes #1160 #1173 #1175 #1176 #1178; `docs/runbooks/hub-render-service.md`; `terraform/gcp/modules/cloudrun-render` |
| Who may render | Hub token, hub personas (`renders:create` or `repos:read`), hub-realm hub-admin. Tenant tokens get 403 | `services/control-api/src/app.js` (`requireRenderer`) |
| Agent tools | `diagram_render` / `html_render` in mcp-axle (operator surface), behind `MCP_AXLE_RENDER_ENABLED`. Hub OpenClaw personas only have the generic `control_api_request` (base64 text, no image part) | `services/mcp-axle/src/edge.js`; an earlier change "Not in this PR" |
| Spoke path to the Control API | Spoke personas call the Control API through the spoke-base `control-api` plugin and the sidecar control proxy; the proxy allowlists resources (no `render`) and caps request bodies at 128 KiB | `brightwire-ai/axle:services/sidecar/src/controlproxy.js`; `your-org/packs-repo:spoke-base/plugins/control-api` |
| Mermaid skill v2 | Shipped in spoke-base (version 2.0.0); its "tool unavailable" rule applies on every spoke today | `your-org/packs-repo#320`; `spoke-base/skills/mermaid/SKILL.md` |
| Akaunting chart | `pdf.engine` (`dompdf` default), `pdf.renderer.url`, `cidrs`, `port` values; no spoke sets them | `brightwire-ai/axle#1127`; `modules/akaunting/chart/values.yaml`; your-org-fleet search 2026-11-02 |
| Akaunting wrapper protocol | Posts multipart to Gotenberg `/forms/chromium/convert/html` with a Google ID token (`PDF_AUTH=gcp-identity`) or no token. The hub service speaks JSON `POST /v1/html` behind the Control API with a render JWT. **Not compatible** without new work (plan section 1, finding C1) | `modules/akaunting/image/patches/gotenberg-pdf-wrapper.php`; `services/render/README.md` |
| P0 spike | No P0 spike report exists. Q1, Q2, Q6 were exercised in #1132's tests and probes; Q3, Q4, Q8 are still open; Q7 is answered by this review (incompatible) | an earlier change body; this review |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Does `@mermaid-js/mermaid-cli` with bundled Chromium render the fleet's existing diagram corpus (~40 fenced blocks in `axle:docs/**` and the wiki) at acceptable fidelity, offline, in a no-egress container on Autopilot (no user namespaces, `--no-sandbox`, like `browser-image`)? | — (P0 spike) | open |
| Q2 | Does the ELK layout (`@mermaid-js/layout-elk`) measurably reduce crossed edges on dense flowcharts, and at what cost? | — (P0 spike, same corpus) | open |
| Q3 | Google Docs image transport: `InsertInlineImageRequest` needs a fetchable URI (PNG/JPEG/GIF, no SVG). Verify (a) tenant-Drive-hosted PNG first; fallback (b) short-lived signed URL. Must demonstrate revocation | — (P0 spike, test tenant) | open |
| Q4 | Vision-check reliability: seed a corpus of deliberately bad diagrams (crossed edges, clipped labels, overlaps) plus good ones; measure the false-pass rate of the Appendix A checklist with the fleet's vision-capable models | — (P0 eval) | open |
| Q5 | Shared-service footprint: image sizes (Gotenberg 8 pinned + render-api with mermaid-cli), p50/p95 latency for a diagram, an invoice, a 20-page report; memory ceiling; queue behaviour under an Akaunting month-end batch | Partial: warm hub renders about 1 s (diagram) and 0.5 s (1-page PDF) on 2026-11-02 (FR-NEXT card); cold start and batch behaviour not measured (`docs/runbooks/hub-render-service.md`) | partial |
| Q6 | Can deterministic SVG-geometry checks (bbox overlap, text overflow — the pageforge-collateral "post-layout bbox check") catch most defects before the vision pass? | — (P0 spike) | open |
| Q7 | Akaunting wrapper compatibility: does the carried-forward PHP wrapper speak to an in-cluster Gotenberg 8 unchanged (the legacy one talked to Cloud Run with an OIDC token), and what auth does the fleet service require from module pods? | No. The shipped service exposes only render-api (JSON `/v1/html`, render JWT) behind the Control API; Gotenberg is on loopback; Cloud Run admits only the Control API service account; the Control API mints render tokens of at most 300 s and only for agent callers. The wrapper needs a new mode and the Control API a module caller route (critic review 2026-11-02; plan finding C1) | answered |
| Q8 | Does an invoice rendered by Gotenberg/Chromium actually beat DomPDF on the tenants' templates (fonts, RTL/Unicode, page breaks), enough to justify flipping the engine? | — (P0 spike, side-by-side) | open |

### 3.2 What was read

- `your-org/packs-repo:spoke-base/skills/mermaid/SKILL.md`, `spoke-base/pack.yaml`, `hub/pack.yaml`, `*/agents.local.json5` — current skill and bindings
- `brightwire-ai/axle:docs/plan/skill-triage-2026-09-20.md` — render.sh + vendored mermaid-cli dropped; office exec-group precedent
- `brightwire-ai/axle:docs/plans/pageforge-migration-audit.md` — `openclaw-seed` unreachable; PageForge not built; Pulse PDF 501
- `your-org/infra-config:cloudrun/pageforge-pdf.md`, `k8s/platform/egress-proxy.yaml`, `docker/akaunting-sso/*`, `k8s/brightwire/akaunting.yaml` — the legacy shared Gotenberg service and both its consumers
- `your-org/fleet-repo:docs/migration/inventory-*.md` — gotenberg-pdf image tags live on three legacy spokes
- `brightwire-ai/axle:modules/akaunting/image/{Dockerfile,patches/gotenberg-pdf-wrapper.php}`, `modules/akaunting/{chart,data-contract.yaml}` — carried-forward client, dormant; PDFs on the tenant PVC
- `brightwire-ai/axle:services/pulse/lib/pageforge/` (via `docs/prd/pageforge-module-prd.md` section 2) — inline-assets pattern, pdf-cache, mupdf raster
- `your-org/gcp-admin-docs:docs/architecture/mermaid-diagrams.md` — legacy client-side-only policy
- `brightwire-ai/axle:services/browser-image/README.md`, `services/gateway-image/README.md`, `services/runner/README.md` — isolation model, removed renderers, dependency-free runner
- `brightwire-ai/axle:services/control-api/src/siterender.js`; an earlier change — site-render, render-and-return-PNG, audit-not-store
- `brightwire-ai/axle:services/mcp/gdrive/src/docs-markdown.ts`; `docs/plan/google-workspace-parity-plan.md` GW-D5 — Docs images deferred
- `your-org/packs-repo:spoke-base/groups/office/skills/word-docs/`, `spoke-base/skills/office-documents/SKILL.md`, `departments/it/skills/sharepoint-client/SKILL.md` — Word/Graph embed paths
- `brightwire-ai/axle:services/mcp/sharepoint/src/document.ts` — PDF→PNG strips returned as viewable MCP content
- `brightwire-ai/axle:services/site-builder/README.md`, `modules/site/module.yaml` — site overlay contract; `media/**` accepts svg
- `brightwire-ai/axle:docs/prd/pageforge-collateral-prd.md`, `docs/prd/pageforge-module-prd.md` — diagram theming contract, bbox check, Typst decision, fonts-baked-in precedent
- `brightwire-ai/axle:docs/prd/pulse-website-review-prd.md` — S5/S10 visual-inspection doctrine
- `your-org/packs-repo:departments/marketing/skills/marketing-diagram-svg/SKILL.md` — SVG fallback boundary

### 3.3 Exit

prd_revise expected after P0 (Q3 may flip the Docs transport; Q4 calibrates the QA loop; Q7/Q8
gate the Akaunting phase).

## 4. Users and scenarios

- **Spoke engineering persona** writes a runbook for the tenant wiki (fenced block renders live —
  no change) and is then asked for "the same diagram in the client proposal doc". Today: apology.
  After: `diagram_render` → visual check → image into the Google Doc or docx.
- **Marketing persona (sophia/diana)** adds an architecture diagram to a spoke website page.
  After: render to brand-themed SVG, visual check, commit SVG + `.mmd` source to the content repo
  `site/media/diagrams/`, reference from MDX; the normal site PR review and dev-site screenshot
  loop applies on top.
- **A tenant bookkeeper (human) or finance persona** downloads an invoice from Akaunting. Today it
  renders via DomPDF (approximate CSS, limited fonts). After the flag flip: real Chromium via the
  fleet renderer, identical URL and UX, DomPDF fallback if the service is down.
- **Hub persona (Elena)** embeds platform diagrams in PRDs and status docs — fenced blocks keep
  working; rendering is only for destinations that need an image.
- **Reviewer persona / human** sees only diagrams that passed the agent's own visual check; the
  verdict and final raster are on the card or thread, as with website screenshots today.

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | One hub-hosted **fleet render service** (working name `services/render`; section 6) with two render capabilities: `mermaid` → SVG/PNG (options: format, scale 1x/2x, theme `default`/`brand`, layout `dagre`/`elk`) and `html` → PDF (Gotenberg-compatible conversion of a **self-contained** HTML document; caller inlines assets, the Pulse `inline.ts` pattern), plus PDF→PNG page previews on request | must | Both capabilities callable; refused inputs (size caps, external refs) get typed errors |
| F2 | Agent tool surface `diagram_render` (and `html_render` for PDF where a seat is entitled). As built (P1) this is a Control API route (`POST /api/tenants/:slug/render/{diagram,html}`) reached from mcp-axle on the hub; spokes reach it through the spoke `control-api` plugin and the sidecar control proxy, not through the governed gateway (v0.5 correction); the rendered raster/page previews return as MCP image content so the calling agent can look at them in-session (1200 px strip behaviour as in `sharepoint_get_doc`) | must | A spoke persona session shows the rendered diagram without any file round-trip |
| F3 | Deterministic post-layout checks on Mermaid SVG: bbox overlaps, text overflow, canvas over `maxEdge`, node count over the style cap; returned as `checks[]` | must | Seeded-defect corpus (Q6): every geometric defect class flagged |
| F4 | Brand theming: tenant `brand.json` `diagram` block (pageforge-collateral contract) → mermaid `themeVariables` for `theme: brand`; neutral platform theme otherwise. For HTML→PDF, fonts come from the curated set baked into the renderer image; brand CSS is the caller's | should | Same source renders neutral on the hub and branded on a spoke with a brand kit |
| F5 | Google Docs embedding: `mcp-gdrive` markdown writer gains image support for renders the agent just produced; transport per Q3; lifts GW-D5 for this case only | must | Drill doc shows the inline diagram; degrade-to-link stays for arbitrary external URLs |
| F6 | Word embedding: rendered PNG feeds the existing paths — `write_docx.py` (office exec group) and `office_document_save` / `sharepoint_upload_file`; no new Word writer | must | Drill docx in SharePoint opens in Word Online with the diagram intact |
| F7 | Website embedding: committed artifact pair in the tenant content repo — `site/media/diagrams/<name>.svg` + `<name>.mmd` beside it, referenced from MDX; CI check in the content-repo template refuses an orphan SVG | must | Dev site serves the SVG; PR diff shows source + artifact together |
| F8 | Mermaid stays the source of truth: a rendered artifact without its fenced/`.mmd` source is an anti-pattern (existing rule, kept) | must | Skill text + F7 CI check |
| F9 | Global `mermaid` skill v2 (Appendix A): authoring, when to render vs stay fenced, the visual-QA loop, per-destination embedding, fallback ladder; eval fixture updated | must | Pack CI green; fixtures for "render and embed" and "refuse to embed unchecked" |
| F10 | Visual-QA loop: render → deterministic `checks[]` → agent inspects the raster with its vision model against the checklist → revise (direction, subgraphs, ELK, split) → re-render; **cap 3 revision rounds**, then fallback ladder or ESCALATE with the last raster attached | must | Q4 eval under the agreed false-pass bar; drill shows a bad diagram fixed before embedding |
| F11 | Akaunting integration: module chart values gain `pdf.engine` (`dompdf` default / `gotenberg`) and the render-service URL + credential wiring; the existing in-image wrapper and its automatic DomPDF fallback are reused unchanged (or minimally patched per Q7) | must | Canary spoke invoice renders via the fleet service; killing the service yields a DomPDF invoice, not a 500 |
| F12 | Pulse `PAGEFORGE_PDF_URL` **may** point at the fleet service where a tenant still uses the legacy PageForge browser, but no work is spent on the deprecated Pulse routes beyond setting the env var; the PageForge module PRD (Typst) remains the collateral plan of record | could | Documented in the plan; no new Pulse code |
| N1 | Renderer sandbox: dedicated deployment; **no egress** (Cloud Run: Direct VPC egress into a subnet with a deny-all firewall; in-cluster fallback: NetworkPolicy); Chromium offline; mermaid `securityLevel: strict` (no click/script/external hrefs); HTML inputs must be self-contained (external `src`/`href` refused or stripped, not fetched); input caps (64 KB mermaid, 10 MB HTML); per-render timeout; non-root read-only rootfs; memory limit; SVG output sanitized; fresh browser context per render, no shared profile | must | Service tests assert each; a document referencing an external URL renders with the reference refused and zero network attempts |
| N2 | Tenancy and identity: one tenant per render call. Two caller classes, separately credentialed and separately auditable: (a) agent calls via the governed gateway tenant header (existing pattern); (b) module pods (Akaunting) via a per-tenant scoped service credential mounted into the module, valid only for that tenant's renders. v0.5 note: on Cloud Run a module pod cannot call the service directly (internal ingress, Control API the only invoker), so (b) is a Control API credential and route, not a render JWT held by the module (plan finding C1/C2). Audit `render.performed` with caller identity, tenant, kind, source hash, byte size — never content | must | Cross-tenant call refused in tests; audit rows visible in `tenants_audit`; a leaked module credential cannot render as another tenant |
| N3 | No hub-side artifact store and no shared cache: the service is stateless; artifacts live in their destination (Drive, SharePoint, content repo, Akaunting's tenant PVC); callers cache in tenant storage keyed by content generation (the legacy `pdf-cache/<slug>.<generation>.pdf` pattern) | must | Service has no bucket/PVC; Akaunting caching unchanged on its own PVC |
| N4 | Scaling and fairness: queue with per-tenant concurrency cap; p95 render seconds, not minutes; HPA within a small ceiling; a month-end Akaunting batch cannot starve interactive diagram renders | must | Q5 load test; limits in the chart |
| N5 | Fonts: curated open fonts baked into the image (pageforge PRD precedent, licence check in the plan); no tenant-uploaded font files in v1 | must | `pdffonts`-style check shows embedded fonts on a drill PDF |
| N6 | Layering law: agents reach rendering only through the governed tool; no exec-based rendering returns to spokes; the runner image stays dependency-free | must | No `mmdc`/`npx` in packs; runner Dockerfile unchanged |
| X1 | Out of scope: live mermaid.js on spoke websites (customer-facing doctrine stays "no live mermaid runtime") | — | — |
| X2 | Out of scope: D2/PlantUML/Kroki multi-engine support; brand-critical collateral rendering (PageForge module PRD owns it, Typst) | — | — |
| X3 | Out of scope: tenant-site page screenshots — already served per-spoke by the gateway browser and `site-render` (#1001); this PRD does not move or duplicate that path (section 6.1) | — | — |
| X4 | Out of scope: retrofitting existing documents; building the service (this PR is PRD + skill draft only) | — | — |

## 6. Options evaluation and decisions

### 6.1 One shared fleet rendering service vs separate renderers

Casey's question: one hub-hosted service covering Mermaid→SVG/PNG, HTML→PDF and page screenshots
for the visual check, or separate per-use / per-spoke renderers?

**Scope note on screenshots.** Tenant-site screenshots are already solved and should stay where
they are: the per-spoke gateway Chromium (`browser-image`) reaches the SSO-gated dev site by
network position, which a hub service cannot do without new credentials or network paths, and
`site-render` (#1001) already hands those rasters to hub personas, audited and unstored. The
visual check for *renders this PRD produces* needs no browser at all: the render service returns
its own raster (diagram PNG, PDF page previews) as viewable tool output. So the real comparison is
over Mermaid and HTML→PDF.

| Criterion | A: one shared hub service (recommended) | B: per-use/per-spoke renderers (Akaunting Gotenberg sidecar per spoke; PageForge spoke renderer; separate mermaid MCP) | C: agent-side CLI |
|---|---|---|---|
| Tenancy isolation | Shared process boundary: must be earned with stateless renders, fresh Chromium context per call, no shared cache, per-tenant credentials and audit (N1-N3). Weaker than a namespace boundary, adequate for content the calling tenant already owns | Strongest: tenant namespace is the boundary; a renderer only ever sees one tenant | None on spokes (no exec); was removed deliberately |
| Scoped identities | Two caller classes (gateway tenant header; per-tenant module credential), one enforcement point, one audit stream | Implicit (namespace), nothing new to build — but no fleet-level audit of renders | n/a |
| Cost | One Deployment, ~1 vCPU / 2 GiB burst, idle-cheap; one image to patch (G7). The legacy fleet ran exactly this shape on Cloud Run | Chromium-bearing pod per books-spoke (4 Books spokes of 7 today) + per collateral spoke + a mermaid service anyway: several GiB of mostly-idle memory and N images to patch | 475 MB vendored node_modules per pack (the thing triage deleted) |
| Scaling | Central queue, per-tenant fairness cap (N4); HPA; burst absorbed once | Scales trivially per tenant, but capacity is stranded per namespace | n/a |
| Fonts & branding | One curated font set baked once; one brand.json→theme mapping; consistent output fleet-wide | Font set duplicated per image; drift between renderers (legacy lesson: Paged.js stripped in one path, promised in another) | Whatever the pod has (nothing) |
| Caching | Renderer stateless; callers cache in tenant storage keyed by generation (legacy `pdf-cache` pattern). No cross-tenant cache keys exist at all | Same caller-side pattern, naturally per-tenant | n/a |
| Precedent | The legacy shared Gotenberg on Cloud Run served all spokes' PageForge **and** Akaunting; its client code is already in this repo (Akaunting wrapper, Pulse route) and speaks this API today | PageForge module PRD designed a spoke renderer — but for the opt-in collateral module with its own bucket, not for fleet-wide basics | The removed seed render.sh |
| Failure blast radius | One service down = diagrams and Gotenberg invoices pause; Akaunting auto-falls-back to DomPDF (by design), agents fall back to fenced source (skill rule) | A broken renderer affects one tenant | n/a |

**Recommendation: A — one shared, hub-hosted fleet render service**, composed as one Deployment
with a pinned upstream **Gotenberg 8** container (the HTML→PDF engine both existing clients
already speak) plus a thin platform **render-api** container (authn/tenant scoping, audit, input
sanitization, the mermaid-cli renderer with its own offline Chromium, SVG geometry checks, PDF
page previews). Trade-offs accepted: process-level rather than namespace-level tenant separation
(mitigated by N1-N3 and the fact that every render's input is content the calling tenant already
holds), and a single point of failure (mitigated by DomPDF fallback, fenced-source fallback, and
the service being stateless and trivially restartable). Option B is rejected as several idle
Chromiums and a font/theming drift machine; it remains right for PageForge's own heavy collateral
lane (Typst, its own module) and for tenant-site screenshots, which stay per-spoke. Option C
stays rejected (triage already removed it once).

### 6.2 Other decisions

| Decision | Chosen (recommended) | Alternatives rejected and why |
|---|---|---|
| Diagram engine | mermaid-cli (mmdc), pinned mermaid 12.x, optional `@mermaid-js/layout-elk` | Kroki: 20 engines to sandbox and patch for one needed engine; D2/brand-critical lanes are PageForge's (its PRD specifies them). Revisit on real D2 demand |
| PDF engine | Upstream Gotenberg 8, digest-pinned, behind render-api | Custom Playwright print service: re-implements what Gotenberg maintains and what both existing clients already speak; wkhtmltopdf/WeasyPrint: weaker CSS; Typst: right for templated collateral (PageForge), wrong for "render this existing HTML invoice" |
| Output formats | SVG canonical for diagrams + PNG 2x for raster destinations; PNG for Google Docs (API accepts no SVG); SVG preferred for websites; PNG 2x for docx; PDF only from the HTML capability | SVG-only (Docs can't take it); PNG-only (blurry, loses text) |
| Theming | Neutral default; `brand.json` `diagram` block → `themeVariables` when present; never hard-code tenant palettes in shared docs | Ad-hoc per-diagram `style` lines as the main path |
| Storage | No hub-side store (N3); artifacts live at their destination; caller-side generation-keyed caching | A rendered-assets bucket: new data surface with no consumer that needs it; PageForge's assets bucket covers collateral later |
| Google Docs transport | P0 Q3: tenant-Drive-hosted PNG preferred (bytes stay in the tenant account, transient permission) vs signed URL fallback | Public bucket URLs — content exposed longer than needed |
| Website path | Committed SVG + `.mmd` pair in the content repo (works today); revisit build-time rehype rendering only if drift becomes real | Build-time mermaid in site-builder: +~300 MB Chromium in every tenant build, artifact skips PR review. Client-side mermaid.js: X1 |
| Visual QA | Mandatory before any embed: deterministic `checks[]` gate, then the authoring agent's vision pass; 3-round cap; SHIP / FIX / ESCALATE verdicts with the raster attached | Advisory-only (Casey asked for the check); human review of every diagram (inverts S10) |
| Fallback ladder | Mermaid revise (direction, subgraphs, ELK, split) → `marketing-diagram-svg` → PageForge lane when it ships → human designer | Fighting mermaid past the cap; silently shipping a bad diagram |
| Akaunting adoption | Opt-in per tenant via module values after the Q7/Q8 spike; DomPDF stays the default and the automatic fallback forever | Flipping fleet-wide at once; building a per-spoke Gotenberg sidecar |
| Relationship to PageForge | Ship the fleet service now; PageForge consumes or supersedes it for collateral when built | Waiting for PageForge (12 of 22 audit items not done) |

## 7. Risks and guardrails

- **Untrusted input in a JS engine / print engine.** Mermaid source and invoice HTML derive from
  tenant data. Guardrails: `securityLevel: strict`; HTML must be self-contained with external
  references refused, never fetched (the caller-inlines-assets pattern the legacy `inline.ts` and
  the Akaunting wrapper already follow); no-egress NetworkPolicy; offline Chromium; input/time/
  memory caps; fresh browser context per render; SVG output sanitized; `browser-image` isolation
  model stated honestly (no Chromium sandbox on Autopilot; the container boundary is the isolation).
- **Cross-tenant bleed in a shared service.** Stateless renders, no shared cache, per-tenant
  credentials for module callers, `render.performed` audit (N2, N3). The namespace-isolation
  alternative is consciously traded away in 6.1; the input is always content the calling tenant
  already possesses.
- **A module credential leaking.** Scoped to one tenant's renders only; rotation via the existing
  module secret machinery; useless against other tenants by construction (N2).
- **Docs image URI exposure (Q3).** Transient, scoped permission; the P0 spike must demonstrate
  revocation.
- **Vision-check false passes (Q4).** Deterministic geometry checks catch mechanical defects
  first; the eval corpus sets the bar before the loop is mandated fleet-wide.
- **Invoice regressions when flipping engines (Q8).** Side-by-side spike, per-tenant opt-in,
  automatic DomPDF fallback preserved in the wrapper (already its behaviour: "The user path must
  NEVER 500").
- **Scope creep toward a general browser/scraping service.** The service renders supplied bytes
  only; navigation, fetching and tenant-site screenshots remain the per-spoke browser's job (X3).
- **Rollback:** additive everywhere. Disable the service: agents fall back to fenced-only (skill
  v2 keeps the v1 rule), Akaunting falls back to DomPDF, nothing else notices.

## 8. Rollout and verification

| Phase | What | Proof | Approval |
|---|---|---|---|
| P0 | Spike: containerized mmdc + pinned Gotenberg; render the fleet diagram corpus; invoice side-by-side (Q8); wrapper compat (Q7); seeded-defect vision eval (Q4); load shape (Q5) | Spike report with renders, latencies, false-pass rate, invoice comparison | Casey on the P0 exit |
| P1 | `services/render` on the hub; `diagram_render` for operator + hub personas; audit wired; skill v2 to hub pack | Hub drill: render + visual loop on 5 real docs diagrams | Routine PR path |
| P2 | Spoke agent access through the spoke `control-api` plugin and sidecar proxy on one canary spoke (skill v2 already shipped, agent-packs #320); Word path drill (F6) | Canary drill per G2; audit shows tenant-scoped renders | Canary per ADR-006 |
| P3 | Google Docs embedding (F5, Q3 transport) on the canary, then fleet | Drill doc on the canary tenant; GW-D5 note updated | Casey (Google-surface deferral) |
| P4 | Akaunting: chart values + per-tenant credential; flip one canary books tenant to `gotenberg` | Canary invoice via the service; kill-switch drill shows DomPDF fallback | Casey (tenant-facing output changes) |
| P5 | Website lane: content-repo CI check (F7); site-authoring/website-module skill cross-references | One published dev-site page with the SVG+source pair | Routine |

## 9. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | USD 350-550 LLM/runner spend (P0 spike incl. invoice side-by-side, render service + chart, two MCP extensions, Akaunting values wiring, skill + fixtures ≈ 16-24 runner cards at the measured USD 5-25/card) + 6-8 human hours (gates, canary, Google-surface and Akaunting approvals, font licence check) | pageforge-module-prd card costing | 1.5 x |
| Run cost | **Supported path (Casey, 2026-10-28): Cloud Run, minimum instances 0.** At low usage (hundreds of renders a month, including cold starts) the request charges sit inside Cloud Run's free tier, so compute is about USD 0, plus Artifact Registry storage under about USD 1. If that free tier is already used, the same volume is still under about USD 1. The in-cluster Deployment remains the fallback and is about USD 20/month on Autopilot because it does not scale to zero. Figures and the unmeasured cold start are in `docs/runbooks/hub-render-service.md` | Cloud Run request-based pricing (2 vCPU / 4 GiB only while a request runs) against the published free tier; Autopilot request billing for the fallback pod | — |
| Cost avoided | Per-spoke Gotenberg sidecars (~4 × idle Chromium pod, one per Books spoke) under option B; 475 MB vendored node_modules never returns to packs; fewer human review cycles on bad diagrams and bad invoices (the 13-revision brochure pattern, pageforge-collateral section 1) | — | — |

## 10. Decisions (Casey, 2026-10-28)

Decisions 1-6 were made by Casey on 2026-10-28 in Hub Mattermost `#modules` ("proceed with your
recommendations"), adopting this PRD's recommended option for each. Decision 7, the same day,
picks Cloud Run over an always-on pod for that shared service.

1. **Shared fleet render service vs separate renderers** (6.1) — **Decided (Casey, 2026-10-28):
   shared service.** One Gotenberg 8 + render-api service serving diagrams and HTML→PDF fleet-wide;
   per-spoke screenshots stay where they are. Where that service runs is decision 7.
2. **Engine composition** (6.2) — **Decided (Casey, 2026-10-28): pinned upstream Gotenberg for
   PDF + mermaid-cli for diagrams**; no Kroki, no custom renderer.
3. **Akaunting adoption** (6.2) — **Decided (Casey, 2026-10-28): per-tenant opt-in flag after the
   Q7/Q8 side-by-side; DomPDF stays the default and the automatic fallback.** Canary one books
   tenant, then offer per tenant (P4 gate stays with Casey). Note: the separately locked interim
   plan `docs/plan/akaunting-books-mcp-pdf-plan.md` (Casey, 2026-10-24) wires the same chart
   values and wrapper to the **existing legacy shared Chromium renderer** now. v0.5 correction:
   the earlier claim that the fleet service could become that URL's target "with no further
   module or chart change" is wrong for the service as shipped (Gotenberg is loopback-only, the
   only endpoint is render-api JSON behind the Control API). A wrapper mode, a Control API module
   route and a module credential are needed (plan P4 units).
4. **Google Docs transport** (6.2, F5, Q3) — **Decided (Casey, 2026-10-28): tenant-Drive-hosted
   PNG**, the PRD's recommended option — safest for tenancy because the image bytes never leave
   the tenant's own Google account and the fetch permission is transient and revocable, unlike any
   platform-hosted URL. The GW-D5 image deferral is lifted for agent-produced renders. The signed-
   URL route remains the documented fallback only if the P0 Q3 spike shows the Drive URI path does
   not work; that outcome returns to Casey.
5. **Website artifact policy** (6.2) — **Decided (Casey, 2026-10-28): committed SVG + `.mmd`
   source pair in the tenant content repo with the CI orphan check**; build-time rendering in
   site-builder stays rejected unless drift becomes real.
6. **QA gate strictness** (6.2) — **Decided (Casey, 2026-10-28): mandatory visual pass** before
   any embed, 3-round revision cap, ESCALATE with the last raster attached.
7. **Where the shared service runs** — **Decided (Casey, 2026-10-28): Cloud Run with minimum
   instances 0**, the way the legacy fleet ran Gotenberg, instead of an always-on Autopilot pod
   (about USD 20/month before anyone rendered). The first request after idle pays a cold start.
   The in-cluster chart stays in the repo, off by default, as the fallback. One Cloud Run service
   with a Gotenberg sidecar (not two services): Gotenberg stays on loopback. Rollout and the cost
   arithmetic are `docs/runbooks/hub-render-service.md`. Cold start duration is not measured until
   that rollout; raising minimum instances above 0 is a later decision because it brings back an
   idle bill.

## 11. Sources

- `your-org/packs-repo:spoke-base/skills/mermaid/SKILL.md` — current global skill, doctrine-only, renderer gap explicit
- `your-org/packs-repo:spoke-base/pack.yaml`, `hub/pack.yaml` — skill bindings
- `your-org/packs-repo:spoke-base/groups/office/skills/word-docs/`, `spoke-base/skills/office-documents/SKILL.md`, `departments/it/skills/sharepoint-client/SKILL.md` — Word/Graph embed paths
- `your-org/packs-repo:departments/marketing/skills/marketing-diagram-svg/SKILL.md` — SVG fallback
- `brightwire-ai/axle:docs/plan/skill-triage-2026-09-20.md` — render.sh and vendored mermaid-cli dropped
- `brightwire-ai/axle:docs/plans/pageforge-migration-audit.md` — `openclaw-seed` 403; PageForge not built; Pulse PDF 501
- `brightwire-ai/axle:modules/akaunting/image/Dockerfile`, `image/patches/gotenberg-pdf-wrapper.php`, `modules/akaunting/data-contract.yaml` — carried-forward Gotenberg client, dormant
- `your-org/infra-config:cloudrun/pageforge-pdf.md` — the legacy shared Gotenberg service
- `your-org/infra-config:docker/akaunting-sso/*`, `k8s/brightwire/akaunting.yaml`, `k8s/platform/egress-proxy.yaml` — legacy Akaunting Gotenberg wiring and network path
- `your-org/fleet-repo:docs/migration/inventory-{brightwire,tenant-c,tenant-d}.md` — gotenberg-pdf image live on three legacy spokes
- `brightwire-ai/axle:services/browser-image/README.md`, `services/gateway-image/README.md`, `services/runner/README.md` — isolation model, removed renderers, dependency-free runner
- `brightwire-ai/axle:services/control-api/src/siterender.js`; an earlier pull request — site-render precedent
- `brightwire-ai/axle:services/mcp/gdrive/src/docs-markdown.ts`; `docs/plan/google-workspace-parity-plan.md` GW-D5 — Docs images deferred
- `brightwire-ai/axle:services/mcp/sharepoint/src/document.ts` — PDF page previews as viewable MCP content
- `brightwire-ai/axle:services/site-builder/README.md`; `modules/site/module.yaml` — site overlay contract
- `brightwire-ai/axle:docs/prd/pageforge-collateral-prd.md`, `docs/prd/pageforge-module-prd.md` — legacy renderer autopsy, diagram theming, bbox check, Typst, fonts precedent
- `brightwire-ai/axle:docs/prd/pulse-website-review-prd.md` — S5/S10 visual-inspection doctrine
- `your-org/gcp-admin-docs:docs/architecture/mermaid-diagrams.md` — legacy client-side-only policy
- `brightwire-ai/axle:modules/docs/image/site/docusaurus.config.js` — wiki client-side rendering

## 12. Changelog

- 2026-11-02 — v0.5: independent critic review (Claude Opus 5.5, Claude Code) recorded in the
  Critic row; verdict approve with changes, P4 blocked as written. Factual corrections: section 2.5
  (state after P1); Q5 partial, Q7 answered (wrapper not compatible with the shipped service);
  F2 and P2 name the real spoke path (control-api plugin + sidecar proxy, not the governed
  gateway); N1 egress wording for Cloud Run; N2 module caller note; Books spoke count 4, not 8;
  decision 3's "no further module or chart change" corrected; Appendix A marked shipped
  (agent-packs #320). No decision changed. Findings and the P2-P5 plan:
  `docs/plan/fleet-rendering-plan.md`
- 2026-10-28 — v0.4: hosting decision (Casey): Cloud Run scale-to-zero is the supported run path;
  section 9 run-cost row replaced; decision 7. The in-cluster Deployment stays the fallback and
  stays off. Cold start not measured (no deploy in that change)
- 2026-10-28 — v0.3: approved by Casey in `#modules` ("proceed with your recommendations");
  section 10 decisions 1-6 marked decided on the recommended options (decision 4: tenant-Drive-
  hosted PNG); cross-reference to the locked interim plan
  `docs/plan/akaunting-books-mcp-pdf-plan.md` added under decision 3
- 2026-10-28 — v0.2: Casey scope addition — accounting-module PDF rendering folded in; PDF
  inventory (legacy shared Gotenberg on Cloud Run, Akaunting wrapper carried forward and dormant,
  Pulse 501 route); shared-vs-separate evaluation (6.1); requirements F11/F12, N2-N5; phases P4-P5;
  decisions 3 and 6 added for Casey
- 2026-10-28 — v0.1 draft (Mermaid inventory + P0 research questions), PR link in the PR body

---

## Appendix A — Draft: global `mermaid` skill v2

**Shipped (v0.5 note):** this draft landed, with small changes, as agent-packs #320 (2026-10-28); the
pack file is now the source of truth and this appendix is history.

**Where this lands:** `your-org/packs-repo:spoke-base/skills/mermaid/SKILL.md`, replacing
v1.0.0 (blob `b990cbb`), with `spoke-base/fixtures/mermaid.eval.yaml` extended and the spoke-base
and hub packs recomposed. Global/fleet skills live in `agent-packs`, not this repo, so the draft
sits here as an appendix; the pack PR follows the P1/P2 phases above. Until `diagram_render`
ships, v2's render/embed sections are inert and its "tool unavailable" rule reproduces v1
behaviour, so the skill can land with P1.

````markdown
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
  version: 2.0.0
  verification: fixtures/mermaid.eval.yaml
  origin: "v1 doctrine + governed rendering (fleet-rendering PRD)"
---

# Mermaid: authoring, rendering, checking, embedding

Mermaid is the default diagram format for docs, wiki pages, runbooks and architecture
notes: open-source (MIT), text-first, git-diffable. The fenced source is always the
source of truth; a rendered image without its source committed or attached is a bug.
No paid Mermaid Chart API and no mermaid.ai dependency.

## 1. Authoring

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
| Google Docs | Rendered PNG (2x), embedded through the Docs writer after the visual check |
| Word / docx | Rendered PNG (2x) into the docx writer or office_document_save |
| Website page (site module MDX) | Rendered SVG committed to `site/media/diagrams/<name>.svg` with `<name>.mmd` beside it |
| Slides / PDF collateral | PageForge lane when available; otherwise PNG 2x + escalate if brand-critical |

If `diagram_render` is not available in your tool surface, deliver the fenced source,
say that rendering is not provisioned for this seat, and do not fake an image. Never
attempt `npx`, `mmdc`, or a headless browser yourself.

## 3. Rendering

Call `diagram_render` with the fenced source and:

- `format`: `svg` for websites and archives, `png` (scale 2) for Docs/Word/chat
- `theme`: `brand` on a spoke with a brand kit, else `default`
- `layout`: start with `dagre`; switch to `elk` when the deterministic checks or your
  own eyes report crossed or overlapping edges on a dense flowchart

The tool returns the image (look at it — it arrives as viewable content), a `checks[]`
list (bbox overlaps, text overflow, size caps), and render metadata. A parse error or
failed check is a revision signal, not something to work around.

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

**Google Docs** — after SHIP: embed the PNG through the Docs writer's image support
(it handles the transport; do not paste public URLs). Keep the `.mmd` source in the
project repo or attach it on the card so the diagram can be revised later.

**Word / docx** — pass the PNG to `write_docx.py` (office exec seats) or
`office_document_save` / `sharepoint_upload_file` (tool-only seats). PNG at 2x; let the
writer size it to the text column.

**Website (site module)** — commit the pair: `site/media/diagrams/<name>.svg` and
`site/media/diagrams/<name>.mmd`, reference `/media/diagrams/<name>.svg` from MDX with
real alt text. The normal content-repo PR review and dev-site screenshot loop applies on
top — the diagram check does not replace the page check.

**Wiki / docs sites** — do not embed images; the fenced block is the deliverable.

## 6. Verification

- The fenced source exists and parses; the reply or PR carries source, never only an image
- `checks[]` clean and a visual pass recorded before any embed
- Destination got the right format (PNG for Docs/Word, SVG for web)
- No renderer invoked outside `diagram_render`
````

**Eval fixture additions** (`spoke-base/fixtures/mermaid.eval.yaml`): a case asserting the agent
refuses to claim an embedded image when the tool is absent; a case asserting the visual-check
loop is described before embedding; a case asserting SVG+`.mmd` pairing for a website ask.
