# Documentation strategy PRD: automated wikis, the Docs module and public docs on the Website module

| Field | Value |
|---|---|
| Product | The documentation layer of every Axle hub-and-spoke: the hub **product wiki** and the per-tenant **spoke wiki** kept current by agents, the **Docs module** that renders them privately inside each spoke, and **public documentation** that some tenants publish on their own website. This PRD fixes the Docs module's homepage failure, makes the automated wikis trustworthy and searchable, moves public docs onto the Website module, and sets the direction for one static-site builder instead of two |
| Status | DRAFT v0.2: owner's decisions taken 2026-09-24 (section 10); for reviewer seat review, then plan |
| Date | 2026-09-24 |
| Author | Claude (Fable 5.1, coordinator seat) with the owner |
| Critic | Reviewer seat (`governance`, reviewer lane, different model family) |
| Parent | `docs/prd/axle-platform-prd.md` 14.2 (module rules M1-M12), 22.1; ADR-006 (6) as amended 2026-09-21 (two curated knowledge layers); `docs/prd/spoke-project-workflow-prd.md` D4/D5 (PRD then plan, P0 research first) |
| Companion | `docs/runbooks/spoke-wiki.md`, `docs/status/2026-09-21-product-wiki.md`, `docs/plan/site-module-plan.md` v0.2, `docs/runbooks/site-module.md`, `docs/adr/ADR-007-demo-spoke-is-the-canary.md` |
| Plan | `docs/plan/documentation-strategy-plan.md`, written after the two P0 spikes (section 3) |
| Cost estimate | dev: 20-26 runner cards at the measured USD 5-25 per card (about USD 200-450) plus 5-7 human hours; run: no new steady-state cost (section 9) |

Historical decision records are marked; current canary decision: ADR-017.

---

## Executive summary

On 2026-09-24 the exemplar private Docs site went down. The cause is small (no tenant has a document at the site root, so Docusaurus builds a site without a homepage and the sync guard refuses to serve it) but the audit behind it found a wider pattern: three more tenants have silently served a stale placeholder since 2026-09-22, three public docs sites are live with "No documents have been published yet", the wiki sites have no search, no landing page and no visible freshness, and the wiki program you asked for exists but runs on one spoke out of seven.

This PRD takes five positions:

1. **The Docs module owns the shell; tenants own pages.** The builder generates the landing page, section order, search and freshness badges. A build without a homepage fails at build time, not at serve time, and the failure reaches telemetry.
2. **The wikis are the product.** Every spoke has its own wiki by default: the source of truth for what the spoke is for, who and what works on it, and what is happening, written so that a new employee who knows little about the business, or a new persona being created, can get oriented from it alone. It carries business facts, not sensitive details or infrastructure. The hub product wiki and the spoke wikis already have the right design (whole-page rewrites, sources per page, reviewer approval, one auto-merge). What they need is upkeep running on every spoke, distribution of the product wiki to every tenant, renderer-neutral front matter and a quality loop that surfaces stale pages.
3. **Public docs live on the Website module, under the tenant's domain, behind the existing human-approved publish request.** Not on the ungated `docs-public` variant of the Docs module, which is retired.
4. **The project's public docs are the product wiki.** It was written customer-facing for this reason; Tenant A Energy is the canary for the public docs path (ADR-007) (historical; superseded by ADR-017).
5. **Docusaurus stays for the internal Docs module; public docs are a page type of the Website module.** The internal wiki sites keep their renderer and get the fixes above. Public docs are rendered by the same Astro site kit that renders a tenant's blog and insights pages, under the tenant's domain. The renderer choice has no effect on what it costs agents to keep a wiki current: they write Markdown pages through a PR either way. (v0.1/v0.2 proposed converging both on the Astro builder; withdrawn in v0.3, D2.)

---

## 1. Problem and goals

The owner's requirement (2026-09-21, restated 2026-09-24): every hub-and-spoke has an automated wiki that agents keep up to date, and some spoke users publish public documentation on their website. Today the private wiki sites are down or stale, unsearchable and unsigned as to freshness; upkeep runs on one spoke; public docs have no governed path.

| Goal | Evidence of success |
|---|---|
| G1 Every enabled Docs site serves a homepage that lists its sections, and a build that cannot produce one fails loudly | Every `docs` Deployment ready; every build Job that exits 0 has published an `index.html`; a sync refusal or init crash appears in the reliability seat's telemetry within 15 minutes |
| G2 Wiki readers can search and can see how fresh a page is | Search box on every Docs site; each wiki page shows its `changed` date; the product wiki index lists pages older than 30 days |
| G3 Wiki upkeep runs daily on every spoke and on the hub | A `wiki-upkeep` runner record per spoke per day (or a recorded "nothing to change"); reviewer decisions within the day; seven spokes plus the hub |
| G4 The product wiki reaches every tenant's agents and, publicly, the exemplar website | `rag_search` on any spoke returns product-wiki pages; the exemplar website answers 200 on its docs path with the product wiki content |
| G5 Public docs are governed like every other customer-facing publish | Nothing reaches a public docs URL without a site-publish request approved by a human; the ungated `docs-public` variant is off on every spoke |
| G6 Public docs are an extension of the tenant website | The docs collection shares the site's header, footer, navigation and brand kit; nothing about the internal Docs module changes for it; Docusaurus keeps rendering the private sites |
| G7 The spoke wiki orients a newcomer | On every spoke, a fresh persona (or a human with no prior context) answers the five onboarding questions (what is this company for, who works here and on what, which customers and engagements are live, which tools are used for what, what changed this month) from the spoke wiki through RAG, each answer citing a `wiki/` page |

## 2. Current state (verified 2026-09-24)

| Area | Today | Source |
|---|---|---|
| Docs module shape | Per-tenant Docusaurus 3.10 site built in-cluster by `docs-builder` from the tenant documents store into a derived `site/` prefix; nginx serves it behind oauth2-proxy; a `public.enabled` variant builds `documents-public/` ungated; CronJob every 15 minutes, no-op when the source hash is unchanged | `brightwire-ai/axle:modules/docs/module.yaml`, `modules/docs/chart/values.yaml`, `modules/docs/migrations/migrate.md` |
| Homepage handling | The builder writes a placeholder `index.md` only when the source has **zero** Markdown files; it never checks that the built output contains `index.html`; the source hash covers documents and a proxy for the scaffold (title, URL, visibility, package.json length), not the builder image | `brightwire-ai/axle:modules/docs/image/build.js` (`main`, the `walk(docsDir)` check, `hash`) |
| Serve-time guard | `sync.sh` refuses to swap in a tree without `index.html` and keeps the current site; on a fresh pod the init container fails instead | `brightwire-ai/axle:modules/docs/sync/sync.sh` (`sync_tree`) |
| Live effect (2026-09-24 13:50Z) | Exemplar `docs` pod `Init:CrashLoopBackOff`, private site 503; Tenant C, Tenant F and Tenant D `docs` pods running a generation built before their wikis were published, refresh sidecars logging "synced tree has no index.html; keeping the current site" every minute since 2026-09-22; the exemplar build Job that morning reported "unchanged; nothing to build" | coordinator seat observation: `kubectl get pods -l axle.dev/module=docs`, sidecar and Job logs, site manifests (recorded here; no status note yet) |
| Why no root document exists | Content repos hold `wiki/**` (published to `documents/wiki/`) and, for the exemplar spoke, the product wiki (`documents/product-wiki/`); only the canary content repo ever had a `docs/index.md`. Docusaurus renders each folder as a category page but nothing maps to `/` | `your-org/<slug>-content` trees (six repos, 2026-09-24); `your-org/content-repo:docs/index.md` |
| Public variant | `public.enabled: true` on the exemplar spoke, Tenant C, Tenant F and the (now disabled) canary; none has a `docs-public/` folder, so the public hostnames serve the "No documents have been published yet" placeholder to the internet | `your-org/fleet-repo:spokes/*/modules.yaml`; HTTP probe 2026-09-24 |
| Site shell | Autogenerated sidebar from folder names, no landing page, no search theme or plugin, `showLastUpdateTime: false`, MDX parsing for `.md` files (`markdown: { mermaid: true }` only) | `brightwire-ai/axle:modules/docs/image/site/docusaurus.config.js`, `sidebars.js` |
| MDX hazard | The product wiki style guide tells authors never to write a bare `<word>` or curly braces because the site reads them as code; the first in-cluster wiki build failed on front matter | `your-org/axle-docs:wiki/README.md` (Style guide, Front matter); `docs/status/2026-09-21-product-wiki.md` (Findings) |
| Product wiki | 20 pages in `axle-docs` `wiki/**`; daily `wiki-upkeep` by the chief-of-staff seat at 13:00 UTC from the Control API digest; the reviewer seat reviews with cited sources; the Control API auto-merges approved wiki PRs (the only auto-merge on the platform); publish workflow validates, renders `index.md`, syncs to the exemplar documents store; PRs #5 (09-21), #6, #7 (09-22), #8 (09-23) merged; none on 09-24 as of 13:50Z | `your-org/axle-docs:.github/workflows/publish.yml`, `wiki/README.md`; `your-org/axle-docs#5..#8`; `docs/operations/fleet-operations-guide.md` section 13 |
| Product wiki distribution | Exemplar documents store only; the hub documents store is "skipped until the bucket exists"; distribution to customer spokes is "off; a per-tenant enable is a fleet value still to design" | `your-org/axle-docs:.github/workflows/publish.yml`; `docs/operations/fleet-operations-guide.md` appendix A |
| Spoke wiki | Template of 10 pages plus style guide; seeded in all seven content repos; skill `wiki-upkeep` in spoke-base 0.1.3 (scribe + reviewer personas, one runner PR a day, `wiki/**` only, tenant-scoped Control API); cron created by hand per gateway; upkeep live on the exemplar spoke only (one PR, 2026-09-21); six customer spokes blocked on a `tenants/<slug>` pack bump that the operator-seat policy denied to the coordinator | `brightwire-ai/axle:docs/templates/spoke-wiki/README.md`, `docs/runbooks/spoke-wiki.md` section 8; `your-org/packs-repo:spoke-base/skills/wiki-upkeep/SKILL.md`; `your-org/content-repo#3` |
| Renderer coupling | Spoke wiki rule 10 mandates "Docusaurus front matter" (`title`, `sidebar_position`); product wiki mandates `title`, `summary`, `changed` and MDX escaping; `wiki/README.md` and `_category_.json` are published and indexed as documents | `docs/templates/spoke-wiki/README.md` rule 10; `your-org/axle-docs:wiki/README.md`; `docs/runbooks/spoke-wiki.md` section 8 (README and category ranking in RAG) |
| Website module | `modules/site`: Astro 7 `site-builder` on the Docs module skeleton, `site/**` overlay in the content repo, dev target (noindex, oauth2-proxy) and prod target built from a release snapshot that only a human-approved `site-publish` request creates; live on canary and Tenant A Energy; custom domains per spoke in plan v0.2 | `brightwire-ai/axle:modules/site/module.yaml`; `docs/plan/site-module-plan.md`; `docs/status/2026-09-22-site-module.md`; `your-org/axle-docs#6` |
| Legacy | Seven `pulse-docs-<slug>` Docusaurus source repos, `pulse-docs`, `gcp-admin-docs`, `your-org-website`: unarchived, last pushed between 2026-05 and 2026-09-19, read by nothing on Axle | `gh repo list your-org` 2026-09-24 |

## 3. P0 preliminary research

Bounded: two rounds, USD 40, three days. Most questions were answered during the 2026-09-24 audit; the open ones gate the plan, not the hotfix.

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Is the homepage failure exemplar-only? | No: four private sites affected, three of them silently stale since 2026-09-22 (section 2, live effect) | answered |
| Q2 | Does Docusaurus 3 parse plain `.md` as CommonMark if asked? | Yes: `markdown.format: 'detect'` parses `.md` as CommonMark and `.mdx` as MDX (Docusaurus 3 docs, "Markdown format"); to be confirmed against the pinned 3.10.1 in the builder test | open (one runner) |
| Q3 | Can the site kit render a `docs` collection (sidebar from folder structure, previous/next, in-page headings) inside the existing `site-builder` image without GitHub or npm egress? | Expected yes: a content collection plus a layout in the platform kit, like the blog collection; dependencies are vendored in the image (`docs/plan/site-module-plan.md`, egress row). Starlight is an option for the layout, not a requirement; confirm with a build in the image | open (one runner) |
| Q4 | Does a static search index (Pagefind or the Docusaurus local-search plugin) work on read-only nginx, behind oauth2-proxy for the private site? | Both are static files fetched from the same origin; no service; expected yes, confirm on the canary | open |
| Q5 | Can the product wiki be published to every tenant's documents store with the identity the docs repo already has? | The docs repo publishes with the shared content-publisher identity, whose grant today covers the exemplar store; each additional tenant store is one Terraform change (hub admin apply) or a hub-side fan-out | blocked-human (decision D5, apply) |
| Q6 | What blocks spoke wiki upkeep on the six customer spokes? | The `tenants/<slug>` pack bump (`control_api_request` in scribe and reviewer `tools.allow`, version 0.1.1), a Cloud Build per pack and a fleet pin per spoke; denied to the coordinator seat by policy | blocked-human (`docs/runbooks/spoke-wiki.md` section 8) |
| Q7 | Do the exemplar spoke wiki and the hub product wiki upkeep actually run daily? | Product wiki: PRs 09-21, 09-22, 09-23, none 09-24 by 13:50Z. Exemplar spoke wiki: one PR 09-21, none since, cron present | open (read the cron run records and the scribe's daily notes) |
| Q8 | Is anything reading the legacy `pulse-docs-*` and `gcp-admin-docs` repos? | Nothing on Axle; confirm no legacy-cluster job still builds them before archiving | open |

### 3.2 What was read

- `brightwire-ai/axle:modules/docs/**` (manifest, data contract, chart, `build.js`, `sync.sh`, Docusaurus config, tests): the module shape and the two-layer homepage failure.
- `brightwire-ai/axle:docs/runbooks/spoke-wiki.md`, `docs/templates/spoke-wiki/**`, `docs/status/2026-09-21-product-wiki.md`, `docs/operations/fleet-operations-guide.md` section 13 and appendix A: the wiki program's design and state.
- `your-org/axle-docs` (tree, `wiki/README.md`, `wiki/docs.md`, `publish.yml`, PRs #1-#8, workflow runs): the product wiki's content, style guide, publish path and cadence.
- `your-org/packs-repo:spoke-base/skills/wiki-upkeep/SKILL.md`: the scribe and reviewer procedures.
- `your-org/fleet-repo:spokes/*/modules.yaml`: which spokes enable `docs` and `public`.
- Six `your-org/<slug>-content` trees and the exemplar `publish.yml`: what is published under `documents/`.
- `brightwire-ai/axle:modules/site/module.yaml`, `docs/plan/site-module-plan.md`, `docs/runbooks/site-module.md`: the Website module's builder, targets and publish gate.
- `your-org/agent-first-site-platform` README: the Astro pilot the site module absorbed.
- Live cluster and stores (read-only): Docs pods, sidecar and Job logs, site manifests, public hostname probes.

### 3.3 Exit

`plan_ok` for phases 1-2 (hotfix and shell) now; phase 3 waits on Q3/Q4 (one runner spike each).

## 4. Users and scenarios

- **A new employee** at a tenant, who knows little about the business, opens the spoke's Docs site on day one: the overview says what the company does and this quarter's priorities, `people.md` says who owns what (humans and personas), `customers.md` lists live engagements and their owners, `tools.md` explains which tool is used for what, and `what-changed.md` shows the last month. Nothing there is sensitive or technical; the detail lives in the tools the pages link to.
- **A department lead persona** creating a new persona for the spoke reads the wiki first: the persona's brief, the department pages and the decision log come from it, so the new agent starts with the spoke's actual context instead of a generic prompt.
- **A spoke persona** answers "what is our go-to-market this quarter?" from the spoke wiki through RAG and cites the page; a human opens the Docs site, searches "pricing", lands on the page and sees it was rewritten two days ago.
- **A salesperson on the exemplar spoke** sends a prospect a link to the public Axle docs on the exemplar website; the page is the product wiki's cost-management page, rendered in the exemplar brand, indexed by search engines.
- **A tenant's operations lead** at Tenant C wants a public help centre for their customers; they add pages under the site's docs collection in their content repo, preview them on the dev target, and a human approves the site-publish request. The pages appear under their own domain.
- **The chief-of-staff seat** (hub admin persona) runs the daily product wiki upkeep; **the scribe** on each spoke runs the spoke wiki upkeep; **the reviewer seat** and each spoke's **reviewer** approve; the Control API merges. Nobody edits a wiki by hand except by PR.
- **The reliability seat** receives an alert when a Docs build cannot produce a homepage or a site pod cannot serve, instead of a sidecar log line nobody reads.
- **The owner** decides what is public and which tenants receive the product wiki, on the EPIC card, once.

## 5. Requirements

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | The Docs builder generates a landing page when no source document maps to the site root (no top-level `index.md`/`index.mdx`/`README.md`, no `slug: /`), listing the top-level sections in a stable order with their titles and page counts | must | unit test in `modules/docs/image/test/build.test.js`; a source of `wiki/` + `product-wiki/` builds a root `index.html` |
| F2 | The builder fails (non-zero exit, no manifest written) when the built output lacks `index.html`; the Job's structured log line names the cause | must | test with a scaffold that produces no root; Job exits 1; `site/.manifest.json` unchanged |
| F3 | The source hash includes the builder image identity (the chart passes the image digest or a build id into the Job), so a new builder rebuilds every tenant on the next CronJob run without `FORCE_BUILD` | must | after the image roll-out all enabled tenants rebuild within 15 minutes; `forceBuild` stays as a manual override |
| F4 | A sync refusal ("no index.html") and a Docs init-container failure surface as telemetry events the reliability seat's nightly rollup and the drift check see | must | one induced refusal on the canary appears in `GET /api/telemetry` (or the module's existing verify path) within 15 minutes |
| F5 | Plain `.md` documents are parsed as CommonMark; `.mdx` keeps MDX | must | `markdown.format: 'detect'` (Q2); a page containing `<placeholder>` and `{braces}` renders as text |
| F6 | Every Docs site has full-text search that runs without an external service (Docusaurus local-search plugin, index built with the site) | must | search returns a wiki page by a phrase in its body on the private site behind oauth2-proxy |
| F7 | Every Docs site shows per-page freshness: the page's `changed` (or `updated`) front matter date as a badge; the landing page lists the ten most recently changed pages and flags pages older than 30 days in a wiki section | should | visible on the exemplar site for `product-wiki/` and `wiki/` pages |
| F8 | Wiki front matter is renderer-neutral: `title`, `summary`, `changed`, `order`; the builder maps them to the renderer (Docusaurus `sidebar_position`, Starlight `sidebar.order`); the two style guides and the two validators are updated; `sidebar_position` remains accepted for one release | must | validators pass on both wikis with the new keys; the Docs site orders pages as before |
| F9 | The publish steps exclude `wiki/README.md` and `_category_.json` from the documents store (the style guide stays in the repo) | should | the RAG index of a spoke lists no `wiki/README.md` document after the next publish and re-index |
| F10 | The product wiki is published to every tenant's documents store under `product-wiki/` (D5), and to the hub documents store when it exists | must | `rag_search "what is Axle's cost management?"` from any spoke returns `product-wiki/cost-management.md` |
| F11 | Spoke wiki upkeep runs on all seven spokes: the six pack bumps, builds and fleet pins from `docs/runbooks/spoke-wiki.md` section 8 land; the cron is declared by the pack or chart instead of created by hand | must (bumps) / should (declared cron) | a runner record per spoke per day for five consecutive days |
| F12 | A weekly wiki audit turn per wiki lists pages older than 30 days, pages whose sources no longer resolve, and pages a persona disputes; the result is a comment on the standing wiki card, not a chat post | should | first audit comment on the exemplar spoke's card |
| F12a | Every spoke has a spoke wiki by default: provisioning seeds `wiki/**` from the template, sets `wiki.enabled: true`, names a scribe and the standard reviewer seat, declares the daily cron and enables the Docs module (private site) and the RAG index; opting out is a fleet value a human sets | must | a newly provisioned spoke has the eleven seeded pages on its Docs site and in RAG before its first persona turn; `spokes/<slug>/values.yaml` defaults documented in `docs/runbooks/spoke-wiki.md` |
| F12b | The spoke wiki template is oriented to a newcomer: `index.md` opens with "what this company does and what this spoke is for"; `people.md` lists humans and personas with roles and ownership; `tools.md` says which tool is used for what; the style guide keeps sensitive details, infrastructure and technical procedure out (rules 4 and 5 stay); the G7 onboarding questions are the template's acceptance test | must | template PR; the five questions answered on the canary from RAG with `wiki/` citations |
| F12c | Persona-authoring and planning skills (`memory-topology`, `prd-draft`, `project-intake` in spoke-base) name the spoke wiki as their first source for the spoke's context, so new agents and new projects start from it | should | skill text updated; a `project-intake` fixture cites a `wiki/` page |
| F13 | Public documentation is a `docs` collection of the Website module (`site/docs/**` in the content repo), rendered by the platform site kit at `/docs` under the tenant's domain with a docs layout (sidebar from the folder structure, previous/next, in-page headings, static search) that shares the site's header, footer and brand kit, exactly as blog and insights pages do; `noindex` on the dev target, indexable on prod. Starlight may implement the layout if it fits the kit; it is not required | must | Tenant A Energy dev target renders a docs collection; prod after a human-approved site-publish request |
| F14 | The project's public docs are the product wiki: the `axle-docs` publish workflow also publishes the wiki into the exemplar site source's docs collection (or the exemplar content repo pulls it), so the exemplar website's `/docs` is the product wiki | must | the exemplar prod site answers 200 on `/docs/cost-management` with the page content |
| F15 | The `docs-public` variant of the Docs module is turned off on every spoke now and removed from the module in the release that ships F13 | must (off) / should (remove) | no public Docs hostname answers 200; `public.*` values gone from the chart |
| F16 | Legacy documentation repos (`pulse-docs-*`, `pulse-docs`, `gcp-admin-docs`, `your-org-website`) are archived after Q8 confirms nothing reads them; the product wiki's `migration-and-onboarding.md` names where their content went | could | repos archived; wiki page updated |
| F17 | The internal Docs module keeps Docusaurus. The question is closed here; it is reopened only if a requirement appears that Docusaurus cannot meet (none is known) | must | this row; no convergence card on the board |
| N1 | Layering law (ADR-006): tenant content repos hold pages only; the builder and shell are platform code, digest-pinned, no tenant literals; no per-tenant fork of the renderer | must | chart tests and the module manifest's image list |
| N2 | No new egress: builders keep vendored dependencies; no GitHub or npm access from a spoke | must | network policies unchanged; the builder image test builds offline |
| N3 | Nothing public without a human: every publish to a public docs URL goes through the site-publish request that `policies/delegation.yaml` excludes from delegation | must | audit shows a `request.approved` by a human before each prod release |
| N4 | Privacy: the spoke wiki never leaves the tenant (private repo, per-tenant store, per-tenant index); the product wiki is the only cross-tenant document set and contains no tenant business content | must | the product wiki validator's identifier checks; distribution config lists only `product-wiki/` |
| N5 | Cost: no new always-on service; search is static; the additional per-tenant build time stays within the current Job limits | must | builder Job duration and memory within `builder.resources` on every tenant |
| N6 | Auditability: wiki changes remain PR-only with the reviewer's decision recorded; the Control API auto-merge stays the only unattended merge | must | unchanged Control API behaviour; no new merge path |
| X1 | Out of scope: a CMS or in-browser editor for wiki pages (Keystatic on the Website module is its own plan) | | |
| X2 | Out of scope: a hosted search service (Algolia or similar) | | |
| X3 | Out of scope: versioned or multilingual docs | | |
| X4 | Out of scope: migrating legacy `pulse-docs-*` content page by page; the wikis replace it | | |

## 6. Decisions and alternatives

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| D1 Where public docs live | The Website module, as a docs collection at `/docs` under the tenant's domain, rendered by the platform site kit like blog and insights pages, gated by the site-publish request | (a) Keep `docs-public` on the Docs module: no human gate, a second public hostname, no brand system, three placeholder sites already live. (b) A separate `docs.<domain>` Docusaurus target: splits SEO and design across two toolchains for one tenant |
| D2 One builder or two (revised v0.3) | Two, by audience: Docusaurus renders the private Docs sites (internal wiki, product wiki); the Astro site kit renders tenant websites including their public docs. Fix the Docs module in place (F1-F9) | Converging both on the Astro builder (the v0.1/v0.2 recommendation): a migration with no user-visible benefit; the renderer does not change what agents write or what an update costs; the two sites have different audiences, designs and governance; the "two toolchains" cost is one 200-line builder script and one 60-line config |
| D3 Who owns the homepage and shell | The platform builder (landing page, order, search, freshness), generated from the documents | Asking each tenant to author a root `index.md`: every tenant would have to know about it; the wikis are the main content everywhere and no tenant has authored docs |
| D4 Front matter | Renderer-neutral keys (`title`, `summary`, `changed`, `order`) mapped by the builder | Keep Docusaurus keys: makes D2 a content migration across eight repos instead of a builder change |
| D5 Product wiki distribution | Every tenant's documents store under `product-wiki/`, plus the project's public site | Exemplar spoke only (today): customer spokes' agents cannot explain the platform they run on, which the wiki was written to do |
| D6 Homepage failure semantics | Fail the build (F2) and generate a landing page (F1); keep the sync guard as the last line | Only the guard (today): a broken build succeeds and the serve layer hides it for days |
| D7 Search | Static local search built with the site (Docusaurus local-search plugin on the Docs module; Pagefind or equivalent in the site kit) | Hosted search: a third-party dependency and a per-tenant key for an internal wiki |
| D8 MDX | CommonMark for `.md`, MDX only for `.mdx` (F5) | Keep MDX for everything and teach agents to escape: the style guide already tries; agent-written prose will keep tripping it |
| D9 Spoke wiki by default (owner, 2026-09-24) | Every spoke gets a spoke wiki at provisioning, on by default, as the spoke's source of truth for humans and agents (F12a-F12c); business facts, no sensitive or technical detail | Opt-in per tenant: a spoke without a wiki has no place a new employee or a new persona can learn the business from, and the RAG corpus starts empty |

**Why the renderer does not change the wiki's running cost.** A wiki update is a persona writing whole Markdown pages and opening one PR through the Control API; the reviewer reads the diff; CI publishes the files; a Job renders them. Docusaurus and Astro both consume the same Markdown and front matter. The only cost that depends on the renderer is platform maintenance of the builder image and its config, paid rarely and once for all tenants, never per page. Pulse is not involved: it is a separate application that links to the Docs site and is not rebuilt by this PRD.

## 7. Risks and guardrails

- **Landing page content leaks structure.** The generated landing lists section names and counts only, never page bodies. Private-site sections are behind oauth2-proxy as before; the public collection is a separate source.
- **Product wiki fan-out widens a grant.** Publishing to every tenant store means the docs repo's publisher identity writes to more stores. Mitigation: a hub-side fan-out (one identity reads the wiki once and writes each store) or per-store Terraform grants scoped to `product-wiki/`; a hub admin applies. The wiki validator already rejects hostnames, secrets and identifiers.
- **Public docs are customer-facing.** Only the site-publish request path reaches prod; dev targets stay `noindex`. The canary follows the current canary decision (ADR-017). The dated ADR-007 designation is historical; superseded by ADR-017. That public site is an accepted soak risk.
- **Two renderers, by design.** Docusaurus renders the private Docs sites and the Astro site kit renders public docs; F8 keeps the wiki front matter neutral so a page can be published on either without edits. The Docs module shell fixes (F1-F9) and the site kit docs layout (F13) are separate, small pieces of platform code.
- **Rollback.** Every site is a derived cache: revert the fleet pin and the previous builder rebuilds from the same documents (the module's existing rollback). F3 means the revert also triggers the rebuild.
- **Policy hard limits.** No new merge path, no new unattended publish, no persona holding a bucket or GitHub credential (ADR-006 (3)); runners keep `write` ops under `wiki/**` and `site/**` only.

## 8. Rollout and verification

| Phase | Scope | Proves | Approves |
|---|---|---|---|
| P0 Research (this PRD) | Q2-Q4, Q7, Q8 spikes; decisions in section 10 | plan_ok | Hub admin (EPIC card) |
| P1 Hotfix (days) | F1-F5 in `modules/docs`; image build and pin; `public.enabled: false` on the three spokes (F15 off); telemetry hook (F4) | All four private sites serve a homepage; canary refusal alert seen; no public placeholder answers | Hub admin merges the axle and fleet PRs; Tenant A Energy first, exemplar spoke second |
| P2 Wiki shell and program (1-2 weeks) | F6-F12: search, freshness, neutral front matter, publish excludes, product wiki fan-out, six pack bumps, declared cron, weekly audit | G2, G3, G4 (RAG part) met on every spoke for five days | Hub admin: pack builds, fleet pins, Terraform apply; reviewer seat reviews the runner PRs |
| P3 Public docs on the Website module (2-3 weeks) | F13, F14 on Tenant A Energy (canary) then exemplar spoke | Tenant A Energy `/docs` live after a human-approved site-publish; exemplar `/docs` is the product wiki | Hub admin approves each site-publish request and the custom-domain steps from site plan v0.2 |
| P4 Cleanup (after P3) | `docs-public` removed from the Docs module (F15 remove); legacy repos archived (F16); product wiki pages `docs.md` and `website.md` updated | No public Docs hostname exists; archives done | Hub admin merges |

Each phase ends with a status note under `docs/status/` and a wiki-upkeep pass that updates `docs.md`, `website.md` and `product-wiki.md` in the product wiki.

## 9. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (LLM spend, runner minutes) | P1: 3-4 cards; P2: 8-10 cards; P3: 7-9 cards; P4: 2-3 cards. 20-26 cards at USD 5-25 measured per card, about USD 200-450 | `docs/plan/hub-pulse-plan.md` measured card costs; the Docs and Website modules share a skeleton, so P3 reuses the builder and chart patterns and the site kit's existing blog collection | 1.5 x per phase |
| Human hours | 5-7 h: six pack builds and fleet pins, one Terraform apply (fan-out grants), site-publish approvals, merges | `docs/runbooks/spoke-wiki.md` section 8; site plan v0.2 gates | |
| Run cost (monthly) | No new service. Static search adds a few MB per site and a little build time. The Docusaurus builder stays as it is | `modules/docs/chart/values.yaml` builder resources | |
| Cost avoided | Four stale or down wiki sites that agents and humans stop trusting; a second public docs toolchain; the legacy `pulse-docs-*` repos' upkeep | | |

## 10. Decisions taken (owner, 2026-09-24)

| # | Question | Decision |
|---|---|---|
| 1 | Product wiki distribution | Every tenant's documents store (D5); the spoke wiki is on by default for every spoke as the spoke's own source of truth (D9, F12a-F12c) |
| 2 | Builder convergence | Withdrawn in v0.3 after the owner's questions (2026-09-24): Docusaurus stays for the internal Docs module; public docs are a page type of the Website module like blog and insights pages (D2, F17) |
| 3 | Public docs URL | `/docs` under the tenant's own domain (D1) |
| 4 | Exemplar public docs content | The whole product wiki minus `migration-and-onboarding.md` and `product-wiki.md`, excluded by front matter (`public: false`) |
| 5 | Immediate unblock | Accepted: a temporary root `docs/index.md` in the exemplar content repo, removed when F1 ships |
| 6 | Board | A "Documentation strategy" project board on the Axle platform Planka project: EPIC plus P1-P4 cards, owned by the chief-of-staff seat; pack bumps, Terraform apply and site-publish approvals as Human Review cards |

No open questions for a human remain; the reviewer seat's critic review is next, then the plan.

## 11. Sources

- `brightwire-ai/axle:modules/docs/image/build.js` — placeholder only on zero Markdown files; no output check; hash excludes the builder image
- `brightwire-ai/axle:modules/docs/sync/sync.sh` — refuses a tree without `index.html`
- `brightwire-ai/axle:modules/docs/image/site/docusaurus.config.js`, `sidebars.js` — no search, autogenerated sidebar, MDX for `.md`
- `brightwire-ai/axle:modules/docs/module.yaml`, `chart/values.yaml`, `migrations/migrate.md` — module shape, `public.enabled`, schedule
- `brightwire-ai/axle:docs/runbooks/spoke-wiki.md` — spoke wiki mechanism and per-tenant state (section 8)
- `brightwire-ai/axle:docs/templates/spoke-wiki/README.md` — spoke wiki style guide (rule 10: Docusaurus front matter)
- `brightwire-ai/axle:docs/status/2026-09-21-product-wiki.md` — product wiki design, live run, findings, not-done list
- `brightwire-ai/axle:docs/operations/fleet-operations-guide.md` — section 13 (wiki upkeep), appendix A (distribution off, hub store pending)
- `brightwire-ai/axle:modules/site/module.yaml`, `docs/plan/site-module-plan.md`, `docs/runbooks/site-module.md` — Website module, targets, publish gate
- `brightwire-ai/axle:docs/adr/ADR-006-operating-model.md`, `ADR-007-demo-spoke-is-the-canary.md` — layering, canary
- `your-org/axle-docs:wiki/README.md`, `wiki/docs.md`, `.github/workflows/publish.yml`; `your-org/axle-docs#1..#8` — product wiki content, style, publish path, cadence
- `your-org/packs-repo:spoke-base/skills/wiki-upkeep/SKILL.md` — scribe and reviewer procedures
- `your-org/fleet-repo:spokes/*/modules.yaml` — `docs` and `public` per spoke
- `your-org/<slug>-content` trees and `your-org/content-repo:.github/workflows/publish.yml` — what reaches `documents/`
- `your-org/agent-first-site-platform` README — the Astro pilot
- Coordinator seat observation 2026-09-24 13:50Z — Docs pod states, sidecar and Job logs, site manifests, public hostname probes

## 12. Changelog

- 2026-09-24 — v0.1 draft (P0 research largely done during the incident audit)
- 2026-09-24 — v0.2: owner's decisions recorded (section 10); spoke wiki by default as the spoke's source of truth (D9, G7, F12a-F12c, newcomer scenarios); D2 explained in plain terms; public docs at `/docs` under the tenant domain
- 2026-09-24 — v0.3: builder convergence withdrawn; Docusaurus stays for the internal Docs module, public docs are a Website module page type (D2, G6, F13, F17, P4, cost); Pulse clarified as out of scope
