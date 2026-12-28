# PageForge collateral module: product requirements

| Field | Value |
|---|---|
| Product | `modules/pageforge`: an opt-in module that lets any spoke's persona team produce customer-ready marketing collateral (full-bleed PDF reports, 16:9 decks, brand-themed diagrams, social images, one-pagers) through a governed tool surface and a standardized collateral lifecycle |
| Status | v0.1 merged 2026-09-22. Split 2026-09-23 at Casey's request: the technical half (renderer, module, brand kit, tool surface, Pulse) continues in `docs/prd/pageforge-module-prd.md`; the team half (roster, skills, harnesses, workflow, Planka card templates) continues in `docs/prd/collateral-team-prd.md` (to be written). This document remains the assessment of record |
| Date | 2026-09-22 |
| Author | your-org-agent (Claude Fable 5.1), read-only research pass over the legacy Pulse repo, the Brightwire spoke export, `agent-packs`, the Brightwire content repo and the Axle repo |
| Critic | Gabriela (reviewer persona, different model family) |
| Parent | `docs/prd/axle-platform-prd.md` (14.2 M1-M12 module contract, PageForge row in the data-class table; 22.1 Pulse layers, "PageForge documents and decks" row); `docs/prd/spoke-project-workflow-prd.md` (D1-D6, 4.1 workflow boards, 4.5 roles, 4.7 archetype owners, 7.1 skills); ADR-004, ADR-006 |
| Companion | `docs/plan/skill-triage-2026-09-20.md` (`client-pageforge` REWRITE into module tools, `spoke-pageforge` DROP, ten `marketing-*` KEEPs); `docs/plan/site-module-plan.md` (media and OG-image lane the site module expects) |
| Origin | Casey, 2026-09-22 01:20 (coordinator status note `docs/status/2026-09-21-overnight-run.md`, stream (7)): spin PageForge off as its own module because some customers will not want it; fix the fact that good-looking full-bleed PDF reports, presentations and website/social diagrams were hard to produce; look for mistakes, confusing guidance and too many harnesses |
| Plan | `docs/plan/pageforge-collateral-plan.md` (to be written after the P0 spike in Section 6) |
| Cost estimate | dev: about USD 900 LLM and runner spend plus 12-16 human hours over five phases; run: USD 30-45 per opted-in spoke per month (Section 6.3) |

---

## 1. Problem and goals

Brightwire's marketing team had every ingredient a collateral pipeline needs (a locked brand contract, a document store with PDF export, four craft personas, ten craft skills, a golden-reference discipline) and still could not reliably ship a good-looking brochure. One brochure went through 13 PDF revisions in a single day (`~/axle-migrate/brightwire/state/latest/tree/workspace/brochure-v2.pdf` … `brochure-v6.pdf`, `brochure-p4c.pdf`, `final.pdf`, 2026-06-22); a single figure reached `FIX6b` plus a voided unauthorized `FIX7` (`…/agents/diana-designer/workspace/out/bw-memory-context-plane-2026-09-11/`); the website loop reached `FIX14`. The flagship "AI Control Plane brochure v3" is ship-locked internally and still waiting for external OK (`your-org-content:wiki/marketing.md`). Meanwhile the platform PRD lists PageForge as a module every spoke would carry, which a customer that only wants CRM and books should never have to pay for or see.

This PRD does three things: states candidly why results were mediocre, specifies PageForge as an opt-in module with a real renderer and quality bars, and defines one collateral lifecycle (five skills, two topologies, one standing board) that any spoke's department pack can adopt.

| Goal | Evidence of success |
|---|---|
| G1 A spoke that opts in can produce a customer-ready one-pager or social image in one author-plus-critic pass, and a report or deck in one author-designer-critic pass, with at most two fix cycles | Fix cycles per asset (from the card) median 1, p90 2; zero assets past 2 without a Human Review entry |
| G2 Renders are print-correct by construction: fonts embedded, running headers and page numbers present, bleed and margins honoured, no overflow rescale | Automated check suite green on every published asset; zero "white sliver" or "font fell back" defects in Human Review notes |
| G3 One tool surface, one brand contract, one critic vocabulary, across spokes | `mcp-pageforge` is the only path to the renderer; `brand.json` v2 is the only brand input; verdicts are `SHIP / FIX / ESCALATE` |
| G4 PageForge is opt-in and invisible where not wanted | No PageForge Deployment, route or Pulse menu item on a spoke without the `modules.yaml` entry; no zero-replica placeholder (PRD 14.2 M2) |
| G5 Persona and skill count on the collateral critical path halves | 7 seats and 15-17 skill loads per flagship asset today (Section 2.3) to 3 seats and 5 lifecycle skills plus the department's positioning skill |
| G6 Content work lands on the standing Content board with the workflow PRD cadence | Every asset is a card with brief, spec path, preview links, checks and verdicts; Monday planning and Friday rollup running four weeks in a row on Brightwire |

Non-goals (v1): video or animated "motion deck" export (the legacy `pageforge.motion.v0` player and its PRDs under `~/.openclaw/workspace/docs/pageforge-motion-*.md`), a WYSIWYG editor, generative imagery as a module capability (see Open Question O6), replacing Pulse dashboards for live charts (charts inside collateral are static exports; live charts stay in Pulse).

---

## 2. Current state (verified)

### 2.1 What PageForge is today

| Area | Today | Source |
|---|---|---|
| Definition | "HTML in GCS is the source of truth. Pulse lists and serves it. Gotenberg turns it into PDF." There is no authoring engine, no template compiler, no Markdown or structured input: an agent hand-writes a complete HTML+CSS document and uploads it | `/home/casey/gcp-admin-docs/docs/pageforge/overview.md:12`; `/home/casey/.openclaw/skills/client-pageforge/SKILL.md` (6,587 lines) |
| Renderer | HTML → `lib/pageforge/inline.ts` (inlines `brand-kits/<slug>.css`, base64-inlines `src=`/`href=` assets, **strips Paged.js**, adds a `window.__pdfReady` shim) → Gotenberg 8 / Chromium 131 on Cloud Run (`/forms/chromium/convert/html`, `preferCssPageSize`, `printBackground`) → PDF → `mupdf` WASM → PNG or ZIP | `brightwire-ai/axle:services/pulse/lib/pageforge/inline.ts`, `…/app/api/pageforge/pdf/[...slug]/route.ts:21-35`, `…/lib/pageforge/raster-pdf.ts`; Cloud Run spec `/home/casey/infra-config/cloudrun/pageforge-pdf.md` |
| Inputs | Raw `.html` (upload route rejects everything else: "Only .html files are supported (DOCX/PDF conversion is not available yet)", 5 MB cap); assets under `documents/<folder>/assets/<doc>/`; one CSS brand kit per tenant at `brand-kits/<slug>.css` | `services/pulse/app/api/pageforge/upload/route.ts:16-19`; `…/brand-kits/[name]/route.ts` |
| Templates | Three: `brand-kit-template.css` (Letter portrait, 557 lines), `landscape-deck-template.html` (1280x720, seven slide archetypes), `example-document.html`; plus a starter skeleton inlined in the skill | `/home/casey/.openclaw/skills/client-pageforge/references/` |
| Fonts | Declared (`'Inter', 'Segoe UI', system-ui`), never loaded: zero `@font-face`, no web-font link, nothing bundled in the Gotenberg container; PDFs fall back to the container's sans | `grep -rn "@font-face" ~/.openclaw/skills/client-pageforge/` (no hits); `brand-kit-template.css` `--font-heading` |
| Charts and diagrams | No chart library; diagrams are hand-authored inline SVG; Mermaid only to pre-freeze SVG offline ("No live mermaid.js runtime") | `overview.md:231`; `client-pageforge/SKILL.md:194` |
| Decks | Own `@page { size: 1280px 720px }` HTML; no reveal.js, no PPTX export | `landscape-deck-template.html:56,73-78` |
| Social images | Explicit non-goal: "do NOT invent these: Social-native templates / crops (IG, LinkedIn, OG 1200x630) … Print-shop 300 DPI masters" | `client-pageforge/SKILL.md:1090-1097` |
| Outputs | Tenant docs bucket, prefixes `documents/`, `brand-kits/`, `trash/`, `pdf-cache/<slug>.<generation>.pdf`; everything proxied through SSO routes, no signed or shareable links | `services/pulse/lib/pageforge/storage.ts`, `pdf-cache.ts`; `overview.md:106-119` |
| Axle surface | Pulse ships the browser and export routes behind `featureFlags.pageforge` (off on Brightwire and canary). `PAGEFORGE_PDF_URL` is a raw env var, absent from `schemas/pulse-config.json` and from every chart template, so PDF export answers 501 on Axle today. `PULSE_DOCS_BUCKET` (`pulse.config.docsBucket`, comment "docs backs PageForge") is the same bucket and the same `documents/` prefix the docs module builds its Docusaurus site from and the rag-api indexer reads | `services/pulse/app/api/pageforge/pdf/[...slug]/route.ts:92`; `charts/axle-spoke/values.yaml:458-461`; `modules/docs/image/build.js:104` (`DOCS_SOURCE_PREFIX ?? 'documents/'`), `modules/docs/data-contract.yaml` |
| Agent path | Not the HTTP API (SSO 307) but a CLI in the skill (`pf-gcs.mjs`, `pf-pdf.mjs`, `pf-png.mjs`, `raster-pdf.py`) with direct bucket access via `PAGEFORGE_BUCKET` and `PAGEFORGE_SA_KEY_FILE` (names only), plus `kubectl cp`; no MCP tools | `client-pageforge/references/`; `~/axle-migrate/brightwire/converted/department-pack/brightwire/personas/main/TOOLS.md:86`; triage verdict REWRITE (`docs/plan/skill-triage-2026-09-20.md:125`) |
| Provisioning | `spoke-pageforge` skill provisions buckets and service accounts from inside an agent (7 GSA references) | triage verdict DROP (`skill-triage-2026-09-20.md:240`) |
| Brand kit sources | Three: `brand-kits/<slug>.css` in the bucket (CSS aliases `--brand-primary` …), `brand/brand.json` in the content repo (nine colours, logo, tagline; read by Pulse), and `BRAND.md` v2.0.0 (palette with extra tokens, Manrope-only typography, logo variants, cover gradient, diagram systems, hard rules, voice) in the legacy workspace. Fonts are named in `BRAND.md` only and shipped nowhere | `your-org-content:brand/brand.json`, `brand/README.md`; `/home/casey/.openclaw/workspace/BRAND.md` 2.1-2.6 |

### 2.2 How the Brightwire marketing team used it

Roster and harnesses (`~/axle-migrate/brightwire/state/latest/tree/agents.local.json5`, `bindings.local.json5`; pack `agent-packs-wt-bw/departments/marketing/`):

| Persona | Role (own words) | Model | Reaches humans |
|---|---|---|---|
| `sophia-marketing` | "Own the marketing function as CMO and orchestrator … you do not build HTML or run screenshot QA loops yourself" | `gateway` alias (`litellm/Auto-performance`), MEMORY swaps to `claude-opus-5-high` | Threads `#marketing` (the only marketing seat with a channel route) |
| `iris-artdirector` | "Raise visual quality to customer-ready before the author burns loops … direction, constraints, chrome grammar, hierarchy and kill criteria" | `marketing-vision` (`gemini-2.5-pro`) | no |
| `diana-designer` | "Turn locked briefs into professional visual assets … You build. You do not self-certify craft Done" | `gateway` + `imageModel: marketing-vision` | no |
| `quinton-quality` | "only craft SHIP/FIX/VETO authority" (cold design QA, T7) | `marketing-vision` | no |
| `vera-critic` | "A second cold pair of eyes after the author and primary QA … even when Quinton stamped SHIP" (T8) | `marketing-vision` | no |
| `marcos-markets` | power-market domain aide; no collateral skills (no `SKILLS.md`) | `grok-4.5` | Threads |

Loop (`…/agents/sophia-marketing/workspace/COLLAB.md`; `your-org-content:wiki/marketing.md` "Asset pipeline"): Casey → Sophia → positioning SoT → Iris AD pack → Sophia `WIREFRAME_LOCK` → Diana build (40 % and 80 % Iris gates) → Quinton cold QA (max 2 FIX) → Vera adversarial critique → Santiago sales gate → Sophia GO → Casey external OK. That is eight sequential hand-offs by `sessions_send` plus Planka comments, seven seats on the critical path (nine identities touched), three model families, five verdict vocabularies (`ARTD_40/80_*`, `SHIP|FIX|VETO`, `CRAFT_SHIP` vs `CUSTOMER_READY`, `CONCUR|DISSENT|ESCALATE|CRITIC_NARROW`, `SE_GO|SE_NARROW`), a Planka board and `loop-watchdog` registration per asset, and 15-17 skill loads for one flagship asset (ten `marketing-*` and `golden-reference-pack`, `brand-extraction`, plus `work-topology`, `project-planning`, `multi-agent-orchestration`, `agent-collab`, `cross-review`).

Assets produced (paths): Diana's canon packs `…/agents/diana-designer/workspace/out/{ai-control-plane-brochure-v3, company-overview-v3, hub-spoke-governance, bw-memory-context-plane-2026-09-11, g1-stem-p1-clone-v1, g3-siemens-p1-cover-clone-v1, p0a-arch-map-v1, continuous-scene-gym-v1, …}/` (each `<slug>.html`, `.pdf`, `-p01.png`, `MANIFEST.md`, `PIN-LOCK-*.txt`); PageForge diagram masters `…/diana-designer/workspace/documents/Marketing/diagrams/<slug>/{master.svg, wire.svg, wireframe.html}`; Iris's frozen pack `…/iris-artdirector/workspace/out/ai-control-plane-brochure-v3-80pct-FROZEN/`; gold set `…/iris-artdirector/workspace/research/golden-ref-pack/`; the brochure iteration trail in `…/tree/workspace/*.pdf` and `qa-p1…p8.png`. Workspace file counts: Sophia 2,145 pdf/png/svg/html, Diana 708, Iris 158, Vera 130. In flight per the wiki: AI Control Plane brochure v3, governance one-pager, Sales Overview v2.2, Discovery deck v2.1, Golden Clone Gym layout catalog.

### 2.3 Why results were mediocre: a candid assessment

Each cause below is cited; together they explain why a competent team produced "AI slop" (the skill's own failure-mode row, `gcp-admin-docs/docs/pageforge/authoring.md:139-152`: "'AI slop' look | No brand, stock gradients, random fonts").

1. **The renderer promised a print engine and delivered a browser.** The brand kit is written for Prince/Paged.js (`position: running(running-logo)`, `@top-left { content: element(running-logo) }`, `counter(pages)`, `brand-kit-template.css:41-97`) but the PDF path strips Paged.js (`inline.ts`: `html.replace(/<script\b[^>]*src="[^"]*paged[^"]*"…/gi, '')`) and Chromium does not implement running elements. The skill admits it: "Gotenberg/Chromium 131 does NOT support the Paged.js/Prince `position:running()` + `content:element()` mechanism" (`client-pageforge/SKILL.md:1172`). Result: running logos and titles silently dead in every PDF, while the template that ships them was never fixed.
2. **Fonts never load.** `BRAND.md` mandates Manrope and bans Inter and system-ui; the kit declares Inter; nothing embeds either. Quinton's MEMORY lists "Inter/system font fallback instead of Manrope" as footgun 4 "to fail on sight" (`…/quinton-quality/workspace/MEMORY.md`). A quality gate spent cycles catching a defect the pipeline guaranteed.
3. **No full-bleed or print CSS model.** `@page` has margins only; no `bleed`, no `marks`, no trim box; "full-bleed" means edge-to-edge within trim. A breakout wider than the page makes Chromium "rescale the whole print to fit, which silently shrinks the COVER so it no longer bleeds (white slivers on right+bottom)" (`SKILL.md:1170`). Two `@page` rule sets fight and "named-page + `!important` both failed in Gotenberg … Measure, don't assume" (`SKILL.md:1160-1163`). Preview (Paged.js) and PDF (native) paginate differently by a page (`SKILL.md:1185`). `background-image` vanishes in PDF because the inliner only rewrites `src=`/`href=` (`SKILL.md:1219`, `inline.ts:92`). Fixed Letter or 1280x720 only; raster export tops out at about 192 DPI at scale 2 (`raster-pdf.ts:44`); PNG export OOM-killed Pulse at 256 Mi (`gcp-admin-docs/docs/runbooks/pulse-pageforge-png-oom.md`).
4. **Agents hand-wrote HTML.** With no templates beyond three references, every asset was a fresh 500-2,000-line HTML file written by an LLM, then measured by screenshot. Every typographic and layout decision (orphans, `break-inside`, container budgets, anchors) had to be re-made per asset and enforced by prose ("heading needs `break-after:avoid` AND a wrapping `break-inside:avoid` unit", `SKILL.md:1151`). Diana's MEMORY records the natural result: "absolute bottom-anchored `.cap` broke when editorial rebuild dropped positioning." A 6,587-line skill is the measure of how much a template engine was missing.
5. **No chart or diagram engine, and brand tokens hard-coded three ways.** Diagrams are hand-drawn SVG (`marker-end` arrowheads "drift in PDF", `SKILL.md:1269`). The one tool-shaped skill, `marketing-diagram-svg`, ships a neutral palette (`tokens.default.json` `#1e293b`/`#d97706`) and a self-test that asserts a legacy pilot palette is *absent* (`# expect #0B3D4A / #E07A5F present; #331956 / #fdc65c absent`), while every persona MEMORY asserts the Brightwire colours as law and `marketing-design-qa` fails a master that "ships the tenant dogfood `#331956`/`#fdc65c` as fleet default". A neutral pack and a tenant brand were never bound by a contract, so each skill guessed.
6. **Brand kit gaps.** `brand.json` (nine colours, one PNG logo) carries less than `BRAND.md` (cover gradient, forest and near-black tokens, logo variant table, diagram systems, voice) and neither carries fonts, spacing, chart palette or social sizes. The CSS kit in the bucket is a third copy. Nothing validates contrast pairs (`BRAND.md` hard rule "no gold text on light" is prose; Quinton's footgun 3 is the same rule, caught by eye).
7. **Too many personas and harnesses for the amount of judgment involved.** Seven seats, eight hand-offs and three model families for one brochure; four of them (Iris, Diana, Quinton, Vera) cannot speak to a human, so every gate and stall routed through Sophia. The workflow PRD's stall table already records the outcome ("Brochure craft thrash 2026-08-21 to 08-26: designer and art-director personas claimed artefact pins not on disk, re-briefed each other … seven containment steps until a gateway bounce"). Sophia's 30-minute heartbeat spun seven identical "Stall scan … C-D3 PARKED external-OK OPEN" entries per day for a week (`…/sophia-marketing/workspace/memory/2026-09-13.md` to `2026-09-17.md`) on a gate only Casey could clear. Diana's MEMORY holds seven separate `WRITE FREEZE` blocks and `TOOLS.md` a "VS-05/06 WRITE BAN … escalated after bypass": the guardrail had to move from prompt to filesystem (`bin/pf-gcs-guard.sh`).
8. **Unclear critic role.** Quinton is "the only craft SHIP/FIX/VETO authority"; Vera must "never replace DesignQA as default gate" yet is "default" for "flagship leave-behinds after DesignQA T7" in the same file (`marketing-adversarial-critique/SKILL.md`); Iris grades at 40 % and 80 % with her own vocabulary; Vera has `marketing-design-qa` installed, the skill she is told not to own. Two critics with two vocabularies and a third grader mid-build is not a quality system, it is a queue.
9. **Confusing or contradictory skill guidance** (all in `agent-packs-wt-bw/departments/marketing/skills/`): owner metadata contradicts `pack.yaml` for eight of ten skills (`marketing-pageforge-author/SKILL.md` `owner: sophia-marketing` vs pack `owner: diana-designer`); `marketing-design-qa` requires loading "one surface module" (`marketing-design-qa-pageforge|-blog|-web`) none of which exists; seven referenced skills are absent from the pack (`marketing-skill-distribution`, `client-pageforge`, `brand-visual-system`, `planka-pm-protocol`, `agent-loop-hardening`, `marketing-blog`, `marketing-website`); script paths are wrong (`scripts/diagrams/check-shell-no-div-graph.py` lives in `marketing-diagram-svg/scripts/`); `marketing-team-collaboration` leaves a sanitization stub inside a bash fence (`the boards module (create a dedicated board …) --name "Asset name"`) and mandates registering the asset in two `loop-boards.json` registries; the fix cap is stated three ways ("Two FIX loops max, then escalate", "Max 2 FIX = loop cap not quality ceiling", "After 2 FIX: escalate options") and observed ordinals ran FIX1 … FIX14; `marketing-design-qa` hard-pins `vision_model_id: litellm/gemini-2.5-pro` and forbids `litellm/Auto` while the deployed default is `litellm/Auto-performance`; quality criteria are mostly adjectives ("5-sec forwardable", "Industrial density with breath", "Push back until great") with three unrelated numeric budgets (≤5 containers, ≤2 chrome dialects, ≤6 labels).
10. **The docs bucket is shared with the docs module.** On Axle, PageForge HTML and the Docusaurus source both live at `documents/` in the tenant docs bucket, and `modules/docs/image/build.js` copies everything under that prefix into the site build. Collateral drafts would become pages of the tenant documentation site and RAG corpus. A collateral store needs its own bucket or prefix and its own data contract.

The three biggest, in order: a renderer that cannot do print (1-3), no templates so agents wrote HTML by hand (4-6), and a team shape that turned quality into a queue (7-9).

---

## 3. Target: `modules/pageforge`

### 3.1 Shape

An Axle module per PRD 14.2 M1: `modules/pageforge/{module.yaml, data-contract.yaml, chart/, image/, templates/, fonts/, golden/, verify/}` with `category: documents`, `agentToolSurface.type: mcp-server` → `services/mcp/pageforge`, opt-in through `spokes/<slug>/modules.yaml`, no zero-replica placeholder. In five lines:

1. **Renderer service** `pageforge-render` in the spoke namespace (digest-pinned image: Chromium with Paged.js executed at render time, `vl-convert` for charts, D2 and Mermaid CLI for diagrams, `resvg` for SVG→PNG, `pptxgenjs` for decks, `pdffonts`/`qpdf` for checks; curated open fonts baked in). It reads a **collateral spec**, renders through a **template**, writes an **asset version** with previews and a machine check report, and exposes nothing outside the namespace except to `mcp-pageforge`.
2. **Templates and fonts** are platform code in the module (versioned, tested against golden examples, engineered by coding runners); tenant material enters only through the **brand kit** (`brand.json` v2) and the spec.
3. **Brand-kit binding**: the module reads `<slug>-content/brand/brand.json` from the tenant bucket at render time; a brand kit that fails validation (contrast, missing font file, missing logo variant) fails the render, not the critic.
4. **Outputs** to a tenant **assets bucket** (`<project>-<slug>-assets`, Open Question O1) under `collateral/<kind>/<asset>/<version>/`, with short-lived preview links returned by the tool and stable `published/` URLs after the human gate; Pulse's PageForge page becomes the human asset browser over that bucket.
5. **Tool surface** through the governed gateway only: `mcp-pageforge` (Appendix A.3), risk-tiered, `pageforge_publish` gated for external use (workflow PRD D2 (b)).

### 3.2 Inputs: the collateral spec

Personas write **content and intent**, not HTML. A spec is a Markdown file with YAML front matter (`kind`, `template`, `format`, `brand`, `audience`, `claims_source`, `data`) and Markdown body with a small set of typed blocks (`:::stat`, `:::quote`, `:::figure chart=…`, `:::diagram d2=…`, `:::cta`). Charts are Vega-Lite specs or CSV plus a chart type; diagrams are D2 or Mermaid source; images are references into the asset's `assets/` folder or the brand kit. The spec lives in the tenant content repo (`<slug>-content/collateral/<asset>/spec.md`) or is passed inline to `pageforge_render`; either way the renderer stores the exact source with the version. An `html` kind exists for template engineering by runners and is denied to personas by tool policy.

### 3.3 Asset types and quality bars

| Asset | Template family | Output | Quality bar (checked by the renderer where marked M, by the critic where marked C) |
|---|---|---|---|
| **Full-bleed PDF report** (4-40 pages) | `report/{brief, whitepaper, proposal}`; Letter and A4; page masters cover, section opener, body, back | PDF (screen and `print` variants; print adds 3 mm bleed and crop marks), PNG per page, source | M: `@page` size and bleed honoured, no horizontal overflow (Chromium layout width ≤ page), running headers and page numbers present on body pages, all fonts embedded and from the brand kit, body ≥ 9.5 pt, captions ≥ 7.5 pt, text contrast AA on every text/background pair, images ≥ 200 DPI at placed size, headings not orphaned, tables and figures `break-inside: avoid`, empty bottom ≤ 18 % except before an opener, links resolve. C: hierarchy (one idea per spread), brand (tokens only, correct logo variant per background), claims traceable to the positioning SoT |
| **Presentation** (16:9) | `deck/{sales, discovery, board, training}`; slide masters cover, agenda, statement, divider, two-column, figure, quote, closing | HTML deck (presentable in a browser), PDF, PPTX (native text and shapes, not screenshots), PNG per slide | M: ≤ 40 words body per slide default (template budget), title ≥ 28 pt, body ≥ 18 pt, contrast AA, one figure per slide max in figure master, fonts embedded, PPTX opens with the same fonts (fallback map declared). C: narrative order, one message per slide, speaker notes present when `notes: true` |
| **Diagram** (architecture, process, org, timeline) | `diagram/{architecture, process, org, timeline}` themes for D2 and Mermaid, plus hand-tuned SVG allowed via `svg` kind for runners | SVG (web, brand-themed, text as text), PNG at 1x/2x, transparent and on-brand-ground variants, "labeled" export as customer default (`BRAND.md` 2.6) | M: brand theme applied (palette from `brand.json` `diagram` block), label font ≥ 12 px at 1x, ≤ 12 primary nodes or the tool suggests splitting, arrowheads as explicit polygons, no text overflow of boxes (post-layout bbox check), colour is never the only encoding for a category (legend or shape). C: reads left-to-right or top-to-bottom in one pass, terminology matches the positioning SoT |
| **Social image** | `social/{announcement, quote, stat, event, og}` | PNG (and JPEG) at platform sizes: LinkedIn post 1200x627 and 1080x1080, X 1600x900, Instagram 1080x1080 and 1080x1350, OG 1200x630, YouTube thumbnail 1280x720 | M: safe area respected (text inside 90 % box), text ≥ 28 px at 1x, ≤ 25 words, contrast AA, logo variant correct for background, file ≤ 5 MB. C: one message, the image survives at 320 px wide thumbnail |
| **One-pager** | `onepager/{product, case, governance, event}` | PDF (screen and print), PNG, source | Report rules at one page; M adds: single page (no overflow to page 2), CTA block present |
| **Charts inside any of the above** | `chart/*` Vega-Lite themes | SVG embedded in the parent | M: the dataviz rules (Appendix A.5): one axis, categorical hues in the brand's fixed order and validated by `validate_palette.js`, sequential single hue, diverging two hues plus neutral midpoint, direct labels for ≤ 4 series, legend for ≥ 2 series, text in text tokens, thin marks |

Every check produces `checks.json` (`{check, status: pass|warn|fail, evidence}`) stored with the version and summarized on the card. A `fail` blocks `pageforge_publish`; a `warn` obliges the critic to look.

### 3.4 Brand-kit contract per spoke (`brand.json` v2)

`brand/brand.json` in the tenant content repo, schema published at `axle/schemas/brand-kit.v2.json`, validated by content-repo CI and by the renderer. It extends today's nine colours and logo with: `fonts` (heading, body, mono: family, files as woff2 in `brand/fonts/`, licence note, fallback stack), `type` (scale, line heights), `palette` (extra tokens: dark chrome gradient, surfaces, text secondary), `logos` (variants by background: light, dark, mono, mark; minimum size), `chart` (categorical order of 6-8 validated hues, sequential hue, diverging pair, status set, light and dark surfaces), `diagram` (node fills, strokes, label colours, arrow style), `social` (default background per template, watermark placement), `voice` (the 4 C's line and a claims-source pointer), `rules` (hard rules as machine checks: forbidden text/background pairs, minimum sizes). Migration: Brightwire's `BRAND.md` 2.1-2.6 maps onto v2 one-to-one; `brand-kits/<slug>.css` is generated from `brand.json` by the renderer and is no longer hand-maintained; `brand-extraction` becomes the onboarding skill that drafts `brand.json` v2 for a new spoke and runs the validator.

### 3.5 Template library and who maintains it

Templates are module code (`modules/pageforge/templates/<family>/<name>/{template.html, styles.css, schema.json, golden/}`), one family per asset type, each with a schema for its typed blocks and at least one golden example rendered in CI. Personas choose a template; they never edit one. Template changes are runner PRs against `axle` (coding agents for template engineering, workflow PRD Section 5), reviewed against the golden renders. A spoke may add tenant templates in `<slug>-content/collateral/templates/` behind a runner-reviewed allowance, the same way `site/components/**` is handled in the site plan.

---

## 4. Standardized collateral lifecycle

Aligned with `docs/prd/spoke-project-workflow-prd.md`: small assets are cards on the standing **Content** workflow board (D1, 4.1); a report or deck with more than one contributor is a project board whose EPIC uses the same five skills. Every asset is a card; the card is the only state.

### 4.1 Skills (department-neutral, in `spoke-base`; department packs add positioning and voice)

| Skill | Owner role | Does | Produces on the card |
|---|---|---|---|
| `collateral-brief` | Owner (department lead persona) | Turns a request into a brief: audience, one message, asset kind and template, format and size, claims source, due date, budget (`max_usd`, fix cycles 2), human gate needed (external yes/no). Uses `delegation-brief` shape (WHAT/WHY/WHERE/CONSTRAINTS/VERIFY/BUDGET/EXIT) with VERIFY pre-filled from the asset's quality bar | `## BRIEF` comment; labels `asset:<kind>`, `external` when customer-facing; due date; assignee |
| `collateral-draft` | Author (content persona) | Writes the spec: copy, structure, data for charts, diagram source, image choices; runs `pageforge_render` for a first version; reads `checks.json` and fixes machine fails itself | Spec path, version id, preview links, checks summary |
| `collateral-design` | Designer (one design persona; used for reports and decks, optional for others) | Reworks layout choices within the template: masters per section, figure sizing, pacing, imagery, chart form (dataviz form heuristic), diagram layout direction; may request a template change as a `lane:runner` card when the template cannot express the need | New version, "what changed and why" note, render previews |
| `collateral-critique` | Critic (one critic persona, different model family from author and designer) | One checklist, one vocabulary: **brand** (tokens only, logo variant, fonts), **legibility** (sizes, contrast, density, thumbnail test), **hierarchy** (one message per page or slide, reading order), **accessibility** (contrast AA, alt text present, colour not the only encoding, tagged PDF headings), **factual accuracy** (every number and claim traced to the claims source or the positioning SoT; no invented testimonials or results). Verdict `SHIP` / `FIX` (numbered items, each pointing at a page or slide and a checklist line) / `ESCALATE` (to Human Review with reason). Critic never edits. Fix cycles capped at 2; the third `FIX` becomes `ESCALATE` | `## CRITIQUE v<n>` comment with the checklist, verdict and the preview it opened |
| `collateral-publish` | Owner | Moves the card to `Review` when `external`; posts one Threads message to the named approver with preview links; on approval (Threads reply or card comment, O7 of the workflow PRD) calls `pageforge_publish`, records the stable URL and destination (assets bucket `published/`, site `media/` via the content repo, deck sent to a customer) on the card and moves it to `Published`. Internal-only assets skip the human gate and publish on `SHIP` | `## PUBLISHED` comment with URL, destination, version, checks status |

Retired from the persona path by these five: `marketing-pageforge-author`, `marketing-art-direction`, `marketing-wireframe`, `marketing-design-qa` (and its phantom surface modules), `marketing-adversarial-critique`, `marketing-diagram-svg` (becomes template code), `marketing-team-collaboration` (its seat rules become the department adapter, workflow PRD 4.7), `golden-reference-pack` (becomes the module's `golden/` and the critic's reference set), `client-pageforge`, `report-builder`, `spoke-pageforge`. Kept: `product-marketing-foundation` (positioning and claims SoT, the critic's factual-accuracy source), `brand-extraction` (renamed `brand-kit-onboarding`).

### 4.2 Topologies

| Asset | Topology (work-topology vocabulary) | Seats | Cycle |
|---|---|---|---|
| Social image, diagram, one-pager, chart export | **Author + critic** (T1 build, T7 verify) | 2 | brief → draft → critique → publish; typical 1 fix cycle; wall clock ≤ 4 h |
| Report, deck (single contributor content) | **Author + designer + critic** (T2 sequential with T7) | 3 | brief → draft → design → critique → (fix by author or designer, ≤ 2) → publish; ≤ 2 business days |
| Multi-section report or deck with several content owners | Project board; EPIC by owner; one card per section with author + designer + critic on the assembled asset | 3 + n authors | Workflow PRD 4.2 lifecycle; assembly is a `collateral-design` card; one critique on the whole |

Rules carried from the workflow PRD: implementer never verifies its own card; critic never edits; evidence is a file the verifier opens (the preview link on the card), never a claim; the stop is card state, not a chat message; recovery attempts and fix cycles are capped at 2, then Human Review.

### 4.3 The standing Content board

One workflow board per spoke named `Content` (Brightwire: merge `Marketing / Brightwire Content` and `Marketing / Collateral Inventory`, 35 of whose 37 cards sit in Backlog), lists `Backlog · This Week · In Progress · Review · Published`, pinned `Cadence` card (owner persona, weekly capacity in assets by kind, publish rules, named human approver). `workflow-weekly` Monday pulls into `This Week` up to capacity and sets due dates; `project-checkin` treats a past-due card in `This Week` or `In Progress` as stalled; Friday rollup reports published versus planned, fix cycles, checks failures by class, cost per asset. Cards carry labels `asset:report|deck|diagram|social|onepager`, `external`, `stalled`; the check-in's `HUMAN_WAIT` finding pages the approver once per two business days instead of a 30-minute heartbeat.

### 4.4 Coding agents versus personas

Coding runners own: templates, brand-kit schema and validator, renderer image, checks, golden renders, `mcp-pageforge`, the Pulse asset browser; requested by `lane:runner` cards from the designer or owner when a template cannot express a need. Personas own: briefs, copy, data, diagram source, template choice, critique, publish. This is the line that was missing: on the legacy spoke the designer persona was doing template engineering by hand for every asset.

---

## 5. Quality method

1. **Reference designs.** Per asset type, three to five reference pieces (public, licensed or Brightwire-authored) with a one-paragraph note on what they do well, in `modules/pageforge/golden/<kind>/references.md`. Brightwire's `golden-ref-pack` and "Golden Clone Gym" captures seed this. The critic's checklist links to them.
2. **Golden examples.** Per template, one or more specs with their expected renders (`golden/<kind>/<template>/{spec.md, expected.pdf, expected-p01.png, checks.json}`) rendered in CI on every template or renderer change; a pixel-diff above threshold fails the PR. This is how templates get better without personas re-learning layout per asset.
3. **Automated checks** in the renderer (Appendix A.4): contrast (WCAG AA on sampled text and background pairs from the DOM), font sizes by role, overflow (layout width versus page and slide box; text clipped in diagram nodes), bleed (background paint reaches the bleed box on `print` variants), links (HTTP status and anchors), fonts embedded (`pdffonts` shows only brand fonts, all embedded), image DPI at placed size, page or slide count versus `expected_pages` when given, dataviz palette validator on charts, PDF tagged and title set, file size. Results as `checks.json`; the tool response includes the summary.
4. **Rendered previews on the card.** Every `pageforge_render` returns preview PNG links (per page or slide, 1x and 2x) which `collateral-draft` and `collateral-design` post to the card comment; the critic grades from the preview it opened and names the version id, so pin drift ("artefact pins not on disk") cannot recur. Pulse shows the same previews in the asset browser.
5. **Metrics** on the `projects` dataset (workflow PRD 4.9): fix cycles per asset, checks failures by class per version, critic kill rate, time brief-to-publish, cost per asset, human interventions per external asset. Monthly process review proposes template and checklist changes as PRs.

---

## 6. Rollout and cost

### 6.1 Phases (Brightwire first; opt-in per spoke via `modules.yaml`)

| Phase | Scope | Exit |
|---|---|---|
| **P0 spike** (2 weeks, bounded, workflow PRD D5) | Prove the renderer: a Brightwire brand.json v2; one report template (cover, opener, body with running header and page numbers, back), one deck template, one D2 diagram theme, one social template; Chromium + Paged.js at render time, fonts baked in, `print` variant with bleed and marks; PPTX from the deck spec; the check suite on the outputs. Compare with a Typst path for long-form reports (O3) | Golden renders for four kinds pass all M checks; Gabriela critique of the renders; decision on Typst; this PRD revised (`prd_revise` or `plan_ok`) |
| **P1 module** | `modules/pageforge` package (manifest, data contract, chart, renderer image, verify suite), assets bucket in Terraform (O1), `services/mcp/pageforge` with the read and `pageforge_render` tools, Pulse asset browser reading the assets bucket, `brand-kit.v2` schema and content-repo CI | Installed on Brightwire by fleet PR; verify suite green; render from a persona through the gateway |
| **P2 lifecycle pilot** | Five skills in `spoke-base` 0.3 with fixtures; marketing department adapter (seats, positioning source); `Content` board created from the workflow template; three assets end to end with Casey at gates only: a governance one-pager (author + critic), the AI Control Plane brochure v3 as a report (author + designer + critic), the diagram set for the website "How we work" section | Three published assets; fix cycles ≤ 2 each; checks green; retro card per asset |
| **P3 breadth** | Social templates for all platform sizes, chart themes, `pageforge_publish` destinations (site `media/` via content repo PR), PPTX polish, tagged PDF | Four weekly Content cycles on Brightwire with Friday rollups |
| **P4 second spoke** | Canary opt-in with a neutral brand kit; then a customer spoke that asks | Module `stable`; catalog entry visible in Pulse (M12) |
| **P5 retirement** | Delete `client-pageforge`, `report-builder`, `spoke-pageforge`, the eight superseded `marketing-*` skills, the `brand-kits/*.css` path, `PAGEFORGE_PDF_URL` and the Pulse PDF/PNG routes; retire the Iris and Quinton seats on Brightwire (Section 7) | Packs signed; Pulse PageForge routes replaced by the asset browser; changelog |

### 6.2 Verification per phase

Module verify suite (M10): renderer health; brand kit loads and validates; golden report renders and passes checks; `mcp-pageforge` `pageforge_status` through the gateway as the spoke; publish denied without approval; nothing in the docs bucket `documents/` prefix is touched.

### 6.3 Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | About USD 900 LLM and runner spend (P0 spike USD 150; P1 USD 350 across renderer, MCP, chart, schema; P2 skills and fixtures USD 150; P3 USD 250) plus 12-16 human hours (Terraform for the bucket, fleet PRs, gate reviews, font licence check) | Comparable module work in `docs/status/2026-09-21-modules-rag-docs-books.md`; runner PR sizes in this repo | 1.5x |
| Run per opted-in spoke | USD 30-45 per month: `pageforge-render` 1 replica at 1 vCPU / 2 GiB requests (Chromium needs the memory; the legacy PNG path OOM'd at 256 Mi), assets bucket storage and egress under USD 3, share of the hub `mcp-pageforge` under USD 5 | GKE Autopilot-equivalent pricing for the spoke node pool; bucket at tens of GB | none; disable scales to zero (M6) |
| Per asset LLM spend | USD 1-3 for a social image or diagram (author + critic, one fix), USD 8-20 for a report or deck (three seats, two fixes) | Two to five turns per seat at current pack model prices; the legacy path spent on 5-14 fix cycles and a 30-minute heartbeat that only reported the same stall | `max_usd` on the card |
| Cost avoided | Gotenberg Cloud Run service and its OIDC path; the `loop-watchdog`-style heartbeat on collateral boards; two persona seats' standing prompts and memory upkeep | Section 2.3 (7) | |

---

## 7. Ranked recommendations

1. **Stop hand-writing HTML.** Introduce the collateral spec and template library; deny the `html` kind to personas. This removes the 6,587-line skill, most per-asset layout defects and most critic cycles in one move.
2. **Give PageForge a print-capable renderer with fonts.** Run Paged.js inside Chromium at render time (running headers, `counter(pages)`, named pages actually work), bake the brand fonts into the image, add `print` variants with bleed and marks, and fail the render on overflow instead of letting Chromium rescale. Evaluate Typst for long reports in P0.
3. **One brand contract, generated CSS.** `brand.json` v2 with fonts, chart and diagram blocks and machine rules; the CSS kit and the diagram tokens are generated from it. Delete `brand-kits/<slug>.css` as a hand-maintained artefact and the three token files in `marketing-diagram-svg`.
4. **Collapse the craft team to three roles.** Author (the department content persona), one designer (Diana; Iris's direction doctrine becomes the design skill's checklist and template masters), one critic (Vera; Quinton's footgun list becomes the critique checklist and the renderer's checks). Retire the Iris and Quinton seats on Brightwire; give the designer and critic a Threads route so they can answer a human directly at a gate. Santiago's sales gate stays a `Review` step only for sales-facing assets, not a seat in the craft chain.
5. **One critic vocabulary and one cap.** `SHIP / FIX / ESCALATE`, checklist of five areas, fix cycles 2 then Human Review; delete `ARTD_40/80_*`, `CRAFT_SHIP` versus `CUSTOMER_READY`, `CONCUR/DISSENT/CRITIC_NARROW`, `SE_GO/SE_NARROW` and the 40 %/80 % mid-build gates.
6. **Make the tool surface governed and the store separate.** `mcp-pageforge` with tiers; `pageforge_publish` gated; a dedicated assets bucket with its own data contract, so collateral never lands in the docs site or the RAG corpus and personas never hold bucket credentials or run `kubectl cp`.
7. **Machine checks before human eyes.** Contrast, sizes, overflow, bleed, fonts, links, DPI, dataviz palette, page count: every one of these was a critic's eyeball job on the legacy spoke and several are the recorded top defects.
8. **Standing Content board with due dates, not one board per brochure.** Merge `Brightwire Content` and `Collateral Inventory`; a heartbeat that reports a human gate every 30 minutes is replaced by the check-in's `HUMAN_WAIT` reminder.
9. **Fix or delete the contradictory skill text now**, before the packs are re-signed: owner metadata versus `pack.yaml`, phantom `marketing-design-qa-*` modules and seven missing skill references, wrong script paths, the bash-fence stub in `marketing-team-collaboration`, the `gemini-2.5-pro` hard pin against the `litellm/default` matrix, the neutral-versus-tenant colour assertions. The five lifecycle skills replace eight of these files; the remaining two (`product-marketing-foundation`, `brand-extraction`) need the metadata fix only.
10. **Drop motion deck, video export and the continuous-scene work from the module's scope** until the static pipeline is customer-ready; keep the PRDs as history.

---

## 8. Open questions for Casey

| ID | Question | Proposed default |
|---|---|---|
| O1 | **Assets bucket.** New `<project>-<slug>-assets` bucket (Terraform, Section 14.2 data-class table gains a row; the CMS row already names an assets bucket, could be shared with the site module's `media/`) or a `collateral/` prefix in the docs bucket with the docs builder taught to ignore it? | New bucket shared with the site module (`media/` and `collateral/` prefixes), one data contract |
| O2 | **Renderer placement.** `pageforge-render` per spoke namespace (tenant isolation, M3, USD 30-45 per spoke) or one hub-side renderer behind `mcp-pageforge` with per-tenant identity (cheaper, but tenant fonts and brand files cross the boundary)? | Per spoke, as a module Deployment |
| O3 | **Long-form engine.** Chromium + Paged.js for everything, or Typst for reports (better typography, real print model, no browser) with Chromium for decks, social and diagrams? Decide from the P0 spike renders | Spike both on the brochure; pick by render quality and check coverage |
| O4 | **Persona consolidation.** Confirm retiring the `iris-artdirector` and `quinton-quality` seats and giving `diana-designer` and `vera-critic` Threads routes; confirm the critic runs on a different model family from the author and designer | As recommended (Section 7, item 4) |
| O5 | **PPTX.** Is native PPTX a must for v1 (sales asks for editable decks) or is a PDF deck plus HTML presentation enough until P3? | Must for decks that go to customers; P1 ships PDF, P3 ships PPTX |
| O6 | **Generative imagery.** Is image generation (illustrations, photography-style hero images) in scope for the module, as a `pageforge_image` tool with brand rules, or stays out (stock and brand illustration library only)? The legacy `marketing-vision` `imageModel` was configured but no skill governed it | Out of v1; brand illustration library in the brand kit; revisit after P3 |
| O7 | **Fonts and licences.** Curated open fonts only (Manrope, Inter, Source Serif, IBM Plex, JetBrains Mono, all OFL) or allow tenant-uploaded commercial fonts in `brand/fonts/` with a licence attestation field? | Open fonts in the image; tenant woff2 allowed with attestation |
| O8 | **Human browser.** Is the Pulse asset browser (with previews and publish state) needed in P1, or are preview links in Threads and on the card enough until P3? | Minimal browser in P1 (list, preview, download); publish state in P3 |
| O9 | **Publish destinations for v1.** Assets bucket `published/` URL and site `media/` via content-repo PR only, or also direct posting (LinkedIn, Ghost/site blog) through other MCP servers? | Bucket and site media only; social posting stays a human step |
| O10 | **Content board ownership** (workflow PRD O2 applies): Sophia owns the `Content` board with Casey as approver in `Review`? | Persona owns; human approves external |

---

## Appendix A. Technical

### A.1 Module package

```
modules/pageforge/
  module.yaml           category: documents; hostname prefix none (no public route; Pulse is the UI);
                        sso: none; agentToolSurface: {type: mcp-server, server: services/mcp/pageforge};
                        lifecycle: install fleet-pr, upgrade (preSyncBackup none, migration none,
                        postSyncVerify argo-postsync-job, rollback fleet-pr), disable values,
                        uninstall platform-job with retainDataUntil; profiles [lite, standard, regulated]
  data-contract.yaml    assets bucket (class tenant-data; prefixes collateral/, published/, previews/;
                        gcs-versioning; retain on disable, retain-until-date on uninstall);
                        brand kit read from the dashboards bucket brand/ (never written);
                        no database, no PVC, no secrets of its own (renderer identity via Workload
                        Identity as the tenant GSA)
  chart/                Deployment pageforge-render (1 replica, 1 vCPU / 2 GiB requests, read-only root,
                        non-root, emptyDir /tmp for Chromium), Service, NetworkPolicy (ingress only from
                        mcp-pageforge pods in platform; egress metadata server and Google APIs),
                        PostSync verify Job (module-tools image), values per axle-spoke key contract
  image/                Dockerfile: node:22 slim + Chromium (digest-pinned), Paged.js, vl-convert,
                        d2, mermaid-cli, resvg, pptxgenjs, poppler-utils (pdffonts), qpdf; fonts/ baked;
                        render server (POST /render, GET /healthz, GET /templates, GET /checks/<id>)
  templates/<family>/<name>/{template.html, styles.css, schema.json, golden/}
  fonts/                OFL fonts as woff2 with LICENSE files
  golden/<kind>/        references.md, expected renders, CI pixel-diff threshold
  verify/verify.sh      health, brand kit validation, golden report render, checks pass, tool smoke
```

### A.2 Render pipeline

`spec.md` (+ `assets/`, `data/`) → schema validation of front matter and typed blocks → brand kit load and validation (`brand.json` v2, fonts present) → template render (Nunjucks-style, no logic in specs) → sub-renders: charts (Vega-Lite + brand theme → SVG via vl-convert; palette validated), diagrams (D2 or Mermaid + brand theme → SVG; post-layout bbox check → resvg PNG), images (sharp: resize, DPI check) → HTML with generated brand CSS and `@page` masters → Chromium (Paged.js polyfill executed, `document.fonts.ready` awaited, layout metrics collected for overflow and empty-bottom checks) → PDF (screen variant; `print` variant re-rendered at trim + 3 mm with `marks: crop cross`), PNG per page via the same Chromium (no second rasterizer), PPTX for decks from the slide model (text as text; images as images; fonts declared with fallback map) → checks (`checks.json`) → write `collateral/<kind>/<asset>/<version>/` (`spec.md`, `render.html`, `out.pdf`, `out-print.pdf`, `deck.pptx`, `p01.png`…, `checks.json`, `manifest.json` with source hash, brand kit version, template version, renderer digest) → return version id, preview links (signed, 24 h), checks summary. Renders are idempotent on (spec hash, brand version, template version, renderer digest); an identical request returns the existing version.

### A.3 `mcp-pageforge` tool surface (`services/mcp/pageforge/tools.yaml`)

| Tool | Tier | Purpose |
|---|---|---|
| `pageforge_status` | read | Renderer health for the tenant, template and brand kit versions (canary smoke tool) |
| `pageforge_list_templates` | read | Families, templates, their block schemas and golden preview links |
| `pageforge_get_brand_kit` | read | The resolved brand kit and its validation report |
| `pageforge_list_assets`, `pageforge_get_asset` | read | Versions, checks, preview and published links for an asset |
| `pageforge_preview_link` | read | Fresh signed preview links for a version (for cards and Threads) |
| `pageforge_render` | write | Spec (inline or content-repo path) → new version with previews and checks; `kind: html` denied unless the caller is a runner identity |
| `pageforge_check` | read | Re-run the check suite on a version (after a checklist change) |
| `pageforge_export` | write | Additional formats for a version (`pptx`, `print` PDF, social size set) |
| `pageforge_publish` | destructive | Copy a version to `published/<asset>/` with a stable URL and optional site `media/` hand-off; requires the gateway approval store (PRD 14.1) with the named approver, satisfying D2 (b) |
| `pageforge_delete_asset` | destructive | Trash an asset (retained 30 days) |

Identity: `mcp-pageforge` runs hub-side, authenticates the tenant from the gateway's signed header (`tenant-header.ts`), reaches `pageforge-render` in the spoke namespace through a `platformNetwork.egress.toTenantNamespaces` entry (as `mcp-planka` does), and never holds bucket credentials; the renderer writes the bucket with the tenant identity. Per-persona attribution comes with the workflow PRD's persona header (7.2) so a version records who rendered it.

### A.4 Check suite (renderer, `checks.json`)

`contrast` (sampled DOM text nodes against effective background, WCAG AA 4.5:1 body, 3:1 large; brand `rules.forbiddenPairs`), `font-size` (by role and asset kind), `fonts-embedded` (`pdffonts`: every font embedded and in the brand kit), `overflow` (document scroll width ≤ page width; per-slide box; diagram label bbox within node), `bleed` (print variant: background paint sampled at the bleed edge), `empty-bottom` (last content bottom versus page bottom, threshold 18 %, exempt before openers), `breaks` (no heading in the last 3 lines of a page; figures and tables unsplit), `links` (HTTP 2xx or 3xx; anchors resolve), `images` (effective DPI ≥ 200 print, ≥ 144 screen; alt text present), `pages` (count equals `expected_pages` when set; one-pager = 1), `chart-palette` (dataviz `validate_palette.js` on the categorical set in light and dark), `pdf-meta` (title, language, tagged headings), `size` (limits by kind). Each check: `pass | warn | fail` with evidence (page, selector or coordinates, measured value).

### A.5 Dataviz rules applied to collateral charts

From the `dataviz` skill (form → colour job → validate → marks → hover → accessibility → look at it): pick the form from the data's job (magnitude, identity, polarity, single headline, change over time; a stat tile is often better than a chart); one axis, never dual-axis; categorical hues in the brand's fixed order, never cycled, a ninth series folds into "Other"; sequential is one hue light to dark, diverging is two hues plus a neutral midpoint, never a rainbow; status colours reserved and never used as a series; thin marks, rounded data ends, 2 px lines, direct labels for ≤ 4 series, a legend for ≥ 2, text in text tokens not series colours; run `scripts/validate_palette.js` for the brand's categorical set on the light and dark surfaces and record the result in the brand kit; render and inspect the output for label collisions and overflow before shipping. Collateral charts are static SVG, so the hover layer is replaced by direct labels and a data table in the appendix when the chart carries more than eight values.

### A.6 Skills placement and fixtures

`spoke-base/skills/collateral-{brief,draft,design,critique,publish}` with prompt-eval fixtures (a brief that must produce a `BRIEF` block with all fields; a spec that must render; a critique fixture where a known gold-on-white violation must be a `FIX`), no hostnames, no credentials, `mcp-pageforge` and `mcp-planka` tools only. `departments/marketing` keeps `product-marketing-foundation` and `brand-kit-onboarding`, and adds an adapter (seats: author Sophia or a writer, designer Diana, critic Vera; claims source; `Content` board defaults). Other departments reuse the five skills with their own author and claims source (sales memos through `departments/sales`; delivery dashboards' static exports through `departments/delivery`).

---

## Appendix B. Sources

- `brightwire-ai/axle:docs/prd/axle-platform-prd.md` 14.2 (modules, PageForge data-class row), 22.1 (Pulse layers) — module contract and the docs-bucket assumption this PRD changes
- `brightwire-ai/axle:docs/prd/spoke-project-workflow-prd.md` — decisions D1-D6, board types, roles, check-in, skills 7.1, stall table (brochure craft thrash)
- `brightwire-ai/axle:docs/plan/skill-triage-2026-09-20.md` — verdicts on `client-pageforge`, `report-builder`, `spoke-pageforge`, the `marketing-*` skills
- `brightwire-ai/axle:docs/plan/site-module-plan.md` — media lane, OG images, `brand.json` tokens reused by the site builder
- `brightwire-ai/axle:services/pulse/{README.md, lib/pageforge/*, app/api/pageforge/**, lib/nav.ts, lib/gcs.ts}`; `charts/axle-spoke/values.yaml` pulse block; `modules/docs/{module.yaml, data-contract.yaml, image/build.js}`; `docs/runbooks/{module-authoring.md, mcp-server-porting.md, pulse-tenant-content.md}`; `schemas/module.schema.json` — what exists on Axle and the module and MCP conventions
- `/home/casey/pulse` (legacy Pulse), `/home/casey/pulse-folders` (June 2026 snapshot), `/home/casey/gcp-admin-docs/docs/pageforge/{overview,authoring,motion-deck}.md`, `/home/casey/gcp-admin-docs/docs/runbooks/pulse-pageforge-png-oom.md`, `/home/casey/infra-config/cloudrun/pageforge-pdf.md` — legacy renderer, docs, known failures
- `/home/casey/.openclaw/skills/client-pageforge/{SKILL.md, references/*}` — authoring path, templates, the admitted Chromium limitations (lines 1151-1270)
- `/home/casey/.openclaw/workspace/BRAND.md` v2.0.0; `your-org/content-repo:brand/{brand.json, README.md}`; `your-org-content:wiki/{marketing.md, tools.md, go-to-market.md}` — brand contract, team cadence, channel structure
- `~/axle-migrate/brightwire/state/latest/tree/{agents.local.json5, bindings.local.json5, openclaw.json}`; `…/agents/{sophia-marketing,diana-designer,iris-artdirector,vera-critic,quinton-quality,marcos-markets}/workspace/{SOUL.md, MEMORY.md, COLLAB.md, HEARTBEAT.md, TOOLS.md, memory/*.md, out/**}`; `…/tree/workspace/*.pdf` — roster, loop, memory notes, produced assets
- `/home/casey/agent-packs-wt-bw/departments/marketing/{pack.yaml, skills/*/SKILL.md}`; `/home/casey/agent-packs-wt-bw/tenants/example/` — the ten craft skills and their contradictions
- `~/axle-migrate/brightwire/converted/department-pack/brightwire/personas/*/TOOLS.md` — legacy env names `PAGEFORGE_BUCKET`, `PAGEFORGE_SA_KEY_FILE` (names only)
- `dataviz` skill (bundled) — chart design method applied in A.5

## Changelog

- 2026-09-22 — v0.1 draft for Gabriela review and Casey merge.
- 2026-09-23 — split: technical scope superseded by `pageforge-module-prd.md`; team and workflow scope to follow in `collateral-team-prd.md`. Sections 2.2-2.3 stay as the assessment of record.
