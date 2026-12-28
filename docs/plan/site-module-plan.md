# Site module plan: replacing Ghost with the agent-first site as an Axle module

| Field | Value |
|---|---|
| Status | v0.2, approved by Casey (recommendations 2026-09-21, v0.2 additions 2026-09-22). **P1/P2 built 2026-09-22** (`docs/status/2026-09-22-site-module.md`, `docs/runbooks/site-module.md`; `www.tenant-a-energy.com` live on the module). P0 hotfix pending deploy (agent-first-site-platform #3). P3/P4 (Brightwire) owned by the operator seat from 2026-09-25 |
| Date | 2026-09-21 (v0.1 and v0.2); status line 2026-09-25 |
| Author | your-org-agent (Claude Fable 5.1), read-only research pass |
| Parent | `docs/prd/axle-platform-prd.md` 14.2 (M1-M12, "Ghost replacement"), 22.1; `docs/prd/spoke-project-workflow-prd.md` D2, O4, O6, Appendix C |
| Patterns reused | `modules/docs` (bucket -> in-cluster build Job -> nginx, oauth2-proxy gate, `docs-public` variant); `docs/runbooks/pulse-tenant-content.md` (content repo -> CI -> tenant bucket); `docs/runbooks/platform-mail.md` (Mailgun relay); Control API runners, requests, reviews (`services/control-api/README.md`) |
| Changes in v0.2 | Casey approved the five recommendations and asked for two additions: (A) custom domains per spoke, designed end to end in section 3.8 with a default hostname `www.<slug>.axle.example.com`; (B) Tenant A Energy first in the rollout (5.2, 8). Hostnames `<slug>-site[-dev].axle.example.com` are replaced by `www.<slug>` / `site-dev.<slug>` throughout. Section 7 questions 7, 8, 9 are answered. |
| Correction 2026-09-22 | The customer zone is `tenant-a-energy.com` (hyphenated, Cloudflare). The earlier text said `tenantaenergy.com`, which is a parked third-party domain. Live since 2026-09-22 15:45 UTC on the Axle edge (first custom domain). |
| Sources read | `your-org/agent-first-site-platform`, `brightwire-ai/your-org-website`, `brightwire-ai/ghost-theme-*` (clones under `/home/casey/site-research/`); hub workspace `~/.openclaw/workspace/docs/agent-first-site-platform-{prd,tdd-plan,cutover-plan,cms-auth-redesign}.md`, `ghost-content-lifecycle.md`, `pulse-ghost-byo-domain-prd.md`; `your-org-fleet/docs/migration/README.md` (section 5, per-tenant table) and `inventory-*.md`; legacy cluster and project reads (`kubectl get deploy/ingress/pvc -A`, `gcloud run/compute/sql/storage/dns`), public HTTP probes of every Ghost host |

## 0. Summary and Casey's two questions

**What the hub built (verified 2026-09-21).** A private Astro 7 static site (`output: 'static'`, MDX, content
collections `pages` / `blog` / `newsletter`) with a bespoke design system and ~30 marketing pages. Two
serving paths exist today:

- `new.example.com` (pilot, `noindex`) = hub VM Caddy (`192.0.2.10`, `/etc/caddy/Caddyfile` line 33)
  -> Cloud Run `afs-pilot-site` in the legacy project (nginx 1.27 + `dist/`, image tag `cutover-f117a36`).
- **`brightwire.ai` and `www` are already cut over** (2026-09-18, commit `b75eb74` "cutover-config: GCS deploy
  for Load Balancer"): A records -> `192.0.2.30` = global HTTPS LB `brightwire-lb-forwarding-rule-prod` ->
  URL map `brightwire-lb-url-map-prod` -> backend bucket `brightwire-site-prod-backend` (`gs://brightwire-site-prod`,
  10 MB, Cloud CDN on); `/blog` and `/blog/*` 301 to `your-org-blog.example.com`, which is the legacy
  Ghost `ghost-prod` behind ingress `192.0.2.50`. The page is indexable (`<meta name="robots" content="index, follow">`,
  `robots.txt: Allow: /`). The fleet migration README (section 5 CMS row, per-tenant table) and
  `cutover-brightwire.md` still say Ghost serves `brightwire.ai`; they are stale on this point.

**Keystatic (the human edit UI) was scaffolded, never deployed**: `apps/cms/` exists, but the org has no
`brightwire-cms` GitHub App (installed apps: `google-cloud-build`, `brightwire-docs-bot`, `your-org-agent`,
`axle-reviewer`), `cms-new.example.com` has no DNS record and no `afs-cms` Cloud Run service exists.

**Blogs and newsletters in the new approach (answer to Casey's question 1).** Content types are files in the
git repo: `src/content/blog/<slug>.mdx` (frontmatter `title, description, pubDate, draft, tags`) and
`src/content/newsletter/issue-NNNN.mdx` (`title, description, issueDate, issueNumber, draft`), validated by Zod
schemas in `src/content.config.ts` and rendered as static pages by `src/pages/blog/[...slug].astro` and
`src/pages/newsletter/[...slug].astro`. That is all the pilot delivers: **no blog index, tag or author pages,
no RSS (`/rss.xml` and `/feed.xml` are 404 on `new.example.com`), no email rendering, no subscriber store,
no send path.** The hub's locked PRD deliberately deferred those: Ghost stays the blog host (side door) and
subscriber system of record; the ESP spike (Resend sandbox) and the weekly subscriber export to
`gs://bw-newsletter-sor/` were planned but not executed (the bucket does not exist). The target design in
section 3 closes this: blog with index/tags/RSS built statically from the same collection; newsletter issues
authored in the repo, rendered twice (web archive page + one-column email HTML), sent through Mailgun's
Messages + Mailing Lists API from a module Job after a human gate, with the tenant bucket as the subscriber
system-of-record mirror. Note that **no tenant has a Ghost newsletter configured today** (`/members/api/site`
returns zero newsletters on all four live Ghost hosts), so this is greenfield, not a migration.

**How humans preview the dev site (answer to Casey's question 2).** Two module targets per tenant: `dev`
(built from every merge to the content repo's `main`, always `noindex`, served at
`site-dev.<slug>.axle.example.com` behind the tenant Keycloak realm through oauth2-proxy, the docs module's
gate) and `prod` (built only from a promoted release tag, indexable, served on the tenant's public hostname).
Humans open the dev URL and sign in with their tenant SSO account; personas reach the same tree in-namespace
(`site-dev-nginx` Service, no gate) for screenshots and link checks. The card for the change carries the dev
URL; production publish is the human gate (workflow PRD D2(b), O4 default "preview is internal; production
promote is the gate"). Optional later: per-PR previews under `/preview/<pr>/` on the dev host.

**Recommendation in five lines.**
1. Build `modules/site` on the `modules/docs` skeleton: platform-owned `site-builder` image (Astro framework
   + design-system kit + collections + blog/RSS + redirects + email render), nginx + sync sidecar, hooks.
2. Tenant content lives in the existing `<slug>-content` repo under `site/` (MDX, media, `site.yaml`,
   `redirects.yaml`, reviewed `.astro` overrides), published by the existing CI to a tenant `site` bucket.
3. Two targets: `dev` (gated, noindex, from `main`) and `prod` (public hostname, from a release tag created
   by the Control API when a human approves a `site-publish` request raised from the card).
4. Serve `prod` through the Axle edge (HTTPRoute on the customer hostname, Cloud CDN via `GCPBackendPolicy`,
   Certificate Manager certificate per customer domain in Terraform, load-balancer authorization by default), retiring
   the per-tenant LB and Cloud Run. Every spoke gets `www.<slug>.axle.example.com` under its tenant certificate;
   a spoke may bring its own apex + `www` for prod (section 3.8).
5. Newsletter: Mailgun Messages + Mailing Lists API from a module Job, human-gated send, subscriber export to
   the tenant bucket; Resend is the fallback if Mailgun list features prove inadequate in P0.

Rollout order (v0.2, Casey's call: Tenant A Energy first): module on canary -> **tenant-a-energy** (no live site today;
Casey owns `tenant-a-energy.com`; the default hostname proves the dev/promotion workflow, then Casey hands over DNS and
it becomes the first custom domain) -> brightwire (dev, then the prod cutover; the canonical/sitemap hotfix stays
an independent P0 awaiting Casey's go) -> tenant-c (`tenant-c.com`, Route 53) -> tenant-d and
tenant-f (default hostnames) -> Ghost and `ghost_*` decommission (MySQL instance `brightwire-ghost-db` also
hosts Akaunting databases, so the instance outlives Ghost until the Books module lands). Section 5.2 has the steps.

## 1. What was built last week

### 1.1 Repositories and history

| Repo | Content | Evidence |
|---|---|---|
| `your-org/agent-first-site-platform` (private, 25 commits 2026-09-17..18, authors "Carlos Hub Admin", "Hub Admin Agent", "Coding Agent") | Astro site + Keystatic scaffold + Cloud Build configs + baseline + cutover plan | `git log` in `/home/casey/site-research/agent-first-site-platform` |
| `brightwire-ai/your-org-website` (2026-05) | The previous Ghost theme (`brightwire/` Handlebars templates, `content-images/`), deployed by `cloudbuild-prod.yaml`: tar the theme to `gs://brightwire-client-example/ghost-theme/`, `kubectl rollout restart deployment/ghost-prod` | `README.md`, `cloudbuild-prod.yaml`, `Dockerfile` |
| `brightwire-ai/ghost-theme-{brightwire,tenant-c,tenant-d,tenant-a-energy,tenant-f}` | Per-tenant Ghost theme sources: brightwire = custom theme `brightwire@2.0.0` (nav "Home · How we work · Learn · About · Consultation", 2026-09-14); tenant-c = a heavily customised Ghost "Source" fork v1.6.1 with nine page templates (`page-{about,solutions,sss,granular-registry,advisory,contact,book,insights}.hbs`, `custom-landing.hbs`, Microsoft Bookings CTA); EC/tenant-a/TENANT_F = the stock Source theme baseline | `find` listings, `git log` per repo |
| Hub workspace `~/.openclaw/workspace/docs/agent-first-site-platform-*.md` | PRD (locked 2026-09-16T22:10Z), TDD plan (C0..C9b), critic folds, CMS auth redesign, cutover plan, Planka ids | files listed in section header |

### 1.2 Architecture and content model

- **Framework**: Astro `^7.3.3`, `@astrojs/mdx`, `@astrojs/sitemap`, TypeScript, Zod (`package.json`). `output: 'static'`;
  no Node runtime in production (PRD §6 "Astro SSR out of scope").
- **Content collections** (`src/content.config.ts`, glob loaders over `src/content/{pages,blog,newsletter}`):
  `pages {title, description?, draft}`, `blog {title, description?, pubDate, draft, tags[]}`,
  `newsletter {title, description?, issueDate, issueNumber?, draft}`. One stub entry each (`hello-pilot.mdx`,
  `issue-0001.mdx`). The Keystatic config (`apps/cms/keystatic.config.ts`) mirrors the same three collections
  in GitHub mode with `branchPrefix: 'cms/'`.
- **Pages** are hand-written `.astro` files, not collection entries: `index, about, how-we-work, consultation,
  services, roadmap, private-ai, privacy, terms, 404, design-system`, plus 17 `learn/*` pages (Learning Hub IA).
  Components: `Hero, StatStrip, AdoptionLadder, ArchitectureDiagram, FeatureGrid, ScrollReveal, Section, Button`;
  tokens in `src/styles/tokens.css`; `BaseLayout` and `LearnLayout`. The `pages` collection is effectively unused
  (`home.mdx` stub) because the craft pages needed component-level markup.
- **SEO switches**: `NOINDEX` (default on: `noindex, nofollow` meta + `robots.txt Disallow: /`) and `SITE_URL`
  (default `https://new.example.com`) in `src/lib/seo.ts` and `astro.config.mjs`; sitemap filtered to drop
  `/design-system` and the stub post; Astro `redirects` for `/home/ /roadmap/ /product/ /services/ /private-ai/`.
- **Consultation integrations**: Formsubmit (`hello@brightwire.ai`) and a Cal.com embed
  (`docs/source-content/consultation-integrations.md`); no backend.
- **Baseline evidence** (`docs/baseline/`): screenshots, Lighthouse JSON, DNS zone snapshot, Ghost slug inventory
  captured 2026-09-17 (`ghost-slugs.json`: 10 pages, 3 posts, 1 author, 4 tags, Ghost 5.130).

### 1.3 Build and deploy

| Path | Config | State on 2026-09-21 |
|---|---|---|
| CI on PRs | `cloudbuild.yaml`: `npm ci`, `npm run build` with `NOINDEX=on`, asserts noindex + robots | Documented trigger `afs-ci`; **no Cloud Build triggers exist in the legacy project now** (`gcloud builds triggers list` is empty); the last builds were manual `gcloud builds submit` (SUCCESS 2026-09-18T20:21Z, FAILURE 2026-09-20/21) |
| Pilot deploy | `cloudbuild.deploy.yaml`: build, docker (`deploy/site/Dockerfile` = `nginx:1.27-alpine` + `dist/`), `gcloud run deploy afs-pilot-site` (256Mi, max 3), smoke `new.example.com` | Cloud Run revision `afs-pilot-site-00020-68l`, image `:cutover-f117a36`; Caddy vhost on the hub VM proxies `new.example.com` |
| Production deploy | `cloudbuild.gcs-deploy.yaml`: build with `NOINDEX=off SITE_URL=https://brightwire.ai`, verify indexable, `gsutil -m rsync -d -r dist/ gs://brightwire-site-prod` | Bucket + backend bucket + LB + managed certificate `mcrt-96eccb2f` for `brightwire.ai, www.example.com`; URL map redirects `/blog*` to the Ghost host |
| Cutover artifact | `cloudbuild.cutover.yaml`: indexable image tagged `cutover-<sha>`, not deployed | Superseded by the GCS path |

Two live defects found while probing:

1. **Production sitemap and canonical point at the pilot host.** `https://brightwire.ai/robots.txt` says
   `Sitemap: https://new.example.com/sitemap-index.xml`, `sitemap-index.xml` lists `https://new.example.com/sitemap-0.xml`,
   and every page's `<link rel="canonical">` is `https://new.example.com/...`. The production build was made
   without `SITE_URL=https://brightwire.ai`. Search engines are being told the canonical site is the
   `noindex` pilot. Fix is a rebuild with the right `SITE_URL` (a `gcloud builds submit --config cloudbuild.gcs-deploy.yaml`
   from a corrected `main`); it should be done on the legacy path before the module exists (section 8, P0).
2. **`origin/main` does not build.** `astro.config.mjs` on `main` has three stray `},` lines after the
   `redirects` block (`node --check` fails: "Unexpected token '}'" at line 66). The hub's working copy
   (`~/.openclaw/workspace/repos/agent-first-site-platform`) holds the three-line fix uncommitted. The
   production artifact was built from that working copy, not from `main`.
3. Minor: the stub newsletter issue is indexable on production (`https://brightwire.ai/newsletter/issue-0001/` = 200,
   "Stub newsletter issue used to validate the collection").

### 1.4 What made it better, for agents and for output

From the hub PRD §1 and §8 (steelmen) and the repo itself:

- **Craft ceiling moved from theme to design system.** Ghost themes (Handlebars, theme API) capped layout,
  motion and component richness; the Astro site has bespoke sections, an animated architecture diagram,
  scroll-reveal, a five-step type scale and brand tokens from the locked `BRAND.md`. The PRD's rubric
  (Lighthouse >= 95 mobile, LCP <= 2.0 s, CLS <= 0.05, WCAG 2.1 AA, reference set langchain.com / linear.app /
  vercel.com / resend.com) is objective and reproducible from `docs/baseline/` plus `scripts/compare-baseline.sh`.
- **Agents author files, not API payloads.** Ghost's Admin API is "HTML-in-a-field"; every structural change was a
  theme redeploy plus a Ghost-JWT dance (`ghost-cms` skill: 791 lines, 18 hostnames, Admin keys in the pod;
  triage: REWRITE). MDX + components is the native output of a coding agent; a change is a PR with a diff, a
  review and a preview, and rollback is `git revert`. This is exactly the runner contract Axle already has
  (`services/runner`: `write` / `replace` / `append-line` ops, PR as output).
- **Git is the system of record for content** (PRD §6 "Content SoR"); the deployed site is a derived cache, the
  same property the docs module relies on (`data-contract.yaml`: `site` prefix is `derived-cache`).
- **Static output has static economics**: no Node, no MySQL, no PVC, CDN in front, rollback by re-deploying a
  previous tree. The pilot's cost ceiling was USD 50/month (PRD §5).
- **What did not ship**: the human edit UI (Keystatic, PRD "required"), PR previews (C8), CODEOWNERS merge gate
  (C9), blog index/RSS, newsletter email render and send (C6, C10), subscriber export (V13), the Tenant A extraction
  note. Casey's cutover decision (2026-09-17, `docs/deploy/redirect-map.json` `casey_decisions`): shape A->C,
  blog stays on the Ghost side door, execution held; the apex was then moved on 2026-09-18 to GCS + LB.

## 2. Gap analysis: Ghost vs the agent-first site (as built and as designed)

Ghost footprint per tenant (legacy cluster, 2026-09-21; `kubectl get deploy,ingress,pvc -A`, `gcloud sql`, `gcloud storage du`):

| Tenant | Ghost workloads | Public hosts | Data | Content (public sitemaps) | Newsletter/members |
|---|---|---|---|---|---|
| brightwire | `ghost-prod` 1/1, `ghost-dev` 1/1 (`ghost-gcs:5.130.6-gcs2.0.1` + cloud-sql-proxy), `dev-website` (nginx static) | `your-org-blog.example.com`, `ghost-dev.example.com`, `brightwire-site-dev.example.com` (Caddy), `dev.example.com`, `dev-static.example.com`; ingress still lists `brightwire.ai`/`www` but DNS no longer points there | MySQL `ghost_prod`, `ghost_dev` (and a stray `ghost`) on `brightwire-ghost-db` (db-f1-micro, 10 GB); PVC `ghost-content` 5 Gi, `ghost-dev-content` 5 Gi; `gs://brightwire-ghost-assets` 36 MB (GCS storage adapter, passthrough); Mailgun SMTP + `bulk_email` configured | 1 post, 1 page, 1 tag, 1 author on the blog host (the marketing pages were the theme) | 0 newsletters; no members form |
| tenant-c | `ghost` 1/1 (`ghost-gcs`) | `tenant-c.com`, `www.tenant-c.com`, `tenant-c-site.example.com` (LB `192.0.2.40`); `tenant-c-site-dev` via Caddy; DNS on the customer's **AWS Route 53** | No MySQL database (the `ghost` Deployment env names no `database__connection__database`; SQLite on PVC `ghost-content` 1 Gi, to confirm in P0); `gs://brightwire-tenant-c-ghost-assets` 53 MB / 263 objects | 0 posts, 1 page in the sitemap; the nine custom page templates carry the site | 0 newsletters; portal script present, no signup form |
| tenant-d | `ghost` 1/1 (`ghost:5-alpine`, SQLite, deployed 2026-09-15) | `tenant-d-site.example.com` | PVC `ghost-content` 1 Gi; no assets bucket | 1 post, 1 page | 0 newsletters; stock Source theme shows a members signup form |
| tenant-f | `ghost` 1/1 (`ghost-gcs`) | `tenant-f-site.example.com` | PVC 1 Gi; `gs://brightwire-tenant-f-ghost-assets` empty | 1 post, 1 page | 0 newsletters; stock theme signup form |
| tenant-a-energy | `ghost` 0/0, `ghost-dev` 0/0 | none live (BYO-domain PRD `pulse-ghost-byo-domain-prd.md` never executed) | MySQL `ghost_tenant_a`; PVC `ghost-dev-content` 5 Gi (2 days old); `gs://tenant-a-energy-ghost-assets` 1.3 MB | n/a | n/a |
| tenant-b, tenant-e | none | none | only `tenant--<slug>--GHOST_THEME_GH_TOKEN` secrets | n/a | n/a |

Platform pieces around Ghost: CronJobs `platform/ghost-dev-idle-scan` and `ghost-dev-nightly-sleep`; hub scripts
`ghost-dev-wake.sh`, `ghost-dev-seed.sh`, `ghost-dev-promote-page.sh` (`ghost-content-lifecycle.md`: draft on
ghost-dev, human approval on the record, promote with `--approval-ref`); secrets `tenant--<slug>--GHOST_*`,
`tenant--<slug>--int--GHOST_DEV_*`, `platform--brightwire--MAILGUN_API_KEY`; skills `ghost-cms` (REWRITE ->
site module tool surface) and `spoke-ghost` (DROP) per `docs/plan/skill-triage-2026-09-20.md`.

| Capability | Ghost today | Agent-first site as built (2026-09-18) | Target (section 3) |
|---|---|---|---|
| Pages | Admin UI / Admin API pages, theme templates per slug | `.astro` pages (craft), `pages` collection unused | MDX pages composed from the kit's components; reviewed `.astro` overrides allowed under `site/` |
| Blog posts | Posts with lexical/HTML, feature image, excerpt, status, scheduled publish | `blog` collection, per-post page only | Index `/blog/`, `/blog/<slug>/`, pagination, `pubDate` scheduling by rebuild, drafts excluded, OG image |
| Tags | `/tag/<tag>/` archives, tag sitemap | frontmatter `tags[]`, no pages | `/blog/tag/<tag>/` pages, in sitemap |
| Authors | `/author/<slug>/`, author sitemap | none | `authors` collection (`site/authors/*.yaml`: name, role, avatar, links); author pages optional (brightwire: 1 author) |
| RSS | `/rss/` per site and per tag | none | `@astrojs/rss` at `/rss/` (Ghost path kept) and `/blog/rss.xml`; per-tag feeds optional |
| Sitemap / SEO | Ghost sitemaps, canonical, meta | `@astrojs/sitemap`, `NOINDEX`/`SITE_URL` flags; production built with the wrong `SITE_URL` | Per-target `SITE_URL`/`NOINDEX` set by the builder from module values; verify hook asserts canonical host, robots and sitemap |
| Redirects | Ghost `redirects.yaml` (admin upload), routes.yaml | Astro `redirects` (5 entries) + LB URL map `/blog*` | `site/redirects.yaml` -> nginx map (301/302, wildcard `:splat`) + Astro internal redirects; seeded from the Ghost export |
| Media | Ghost uploads to the GCS storage adapter (`content/images/YYYY/MM/`) or PVC | `public/` in the repo (12 files) | `site/media/` in the content repo -> tenant bucket; Astro image pipeline at build; Ghost images imported under `media/ghost/` with `/content/images/*` rewrites |
| Preview / staging | `ghost-dev` (scale-to-zero, Caddy host, promote script) | `new.example.com` (Cloud Run, noindex, public but unlisted) | `dev` target behind the tenant Keycloak gate; `prod` from a release tag; per-PR previews later |
| Human editing | Ghost admin (local passwords, not SSO) | Keystatic scaffold, not deployed | GitHub web editor / PR for now; Keystatic (or Pulse editor) decision in P0 (section 7) |
| Newsletter: subscribers | Ghost members (none configured to a newsletter) | none (Ghost as SoR by PRD) | Mailgun mailing list per tenant + weekly CSV export to the tenant bucket (SoR mirror) |
| Newsletter: send | Ghost bulk email via Mailgun (`bulk_email__mailgun__*` env on brightwire only) | none | Module `send` Job: rendered email HTML from the bucket -> Mailgun Messages API to the list; human-gated |
| Newsletter: unsubscribe | Ghost portal | none | Mailgun `%unsubscribe_url%` with list-unsubscribe headers; unsubscribes mirrored in the export |
| Newsletter: analytics | Ghost email analytics (opens/clicks) | none | Mailgun Events/Stats API -> Pulse dataset `site-newsletter` (opens, clicks, unsubscribes, bounces) |
| Signup form | Ghost portal / theme form (present on EC/TENANT_F stock themes) | none (PRD forbade a parallel form) | `site-forms` endpoint in the module (double opt-in to the Mailgun list) in P6; until then, no form |
| Members / paywall | Available, not used (no paid members, no newsletters) | out of scope | out of scope (record as a non-goal; re-evaluate if a tenant asks) |
| Comments | Ghost native comments (members), not observed in use | none | none; third-party embed is a content decision |
| Search | Ghost search (`search-toggle.hbs` in stock themes) | none | Pagefind static index at build (optional, P4) |
| Forms / booking | Theme-embedded Formsubmit, Cal.com, Microsoft Bookings | Formsubmit + Cal.com on brightwire | Same embeds via MDX components; no backend |
| Custom domain | Manual ManagedCertificate + ingress host + Ghost `url` (`pulse-ghost-byo-domain-prd.md`) | LB + managed cert in the legacy project (brightwire only) | Terraform `edge` custom-domain certificate (Certificate Manager, DNS authorization) + HTTPRoute hostname; DNS is a human edge |
| Agent tool surface | `ghost-cms` skill with Admin keys in the pod | none | Runner PRs to the content repo + `site-publish` request; read-only `mcp-site` later (build status, preview URL, redirect check) |

## 3. Target design: `modules/site`

### 3.1 Shape

Same skeleton as `modules/docs` (manifest, data contract, chart, digest-pinned images, hooks, verify suite),
with a `site-builder` image in place of `docs-builder` and two serving targets instead of private/public.

```
<slug>-content (GitHub)                 tenant bucket <project>-<slug>-site              spoke-<slug> namespace
  site/                                   src/main/<sha>/ ... (CI on merge to main)        Job site-build-dev   (wave -1, Sync hook + CronJob */15)
    site.yaml  nav, footer, hostnames,    src/release/<tag>/ ... (CI on release tag)       Job site-build-prod  (on new release manifest; CronJob */15 for scheduled posts)
               analytics, newsletter      dev/  built tree + .manifest.json                Deployment site-dev  = nginx + sync sidecar + oauth2-proxy (tenant realm)
    pages/*.mdx  blog/*.mdx               prod/ built tree + .manifest.json                Deployment site-prod = nginx + sync sidecar, HTTPRoute <public hostname>, GCPBackendPolicy cdn
    newsletter/*.mdx  authors/*.yaml      email/<issue>.html + .txt (rendered issues)      Job site-send (P6; human-gated newsletter send via Mailgun API)
    media/**  redirects.yaml              exports/subscribers-<date>.csv (P6)
    components/*.astro (reviewed overrides)
```

- **Builder image** (`modules/site/image`, platform code, digest-pinned, cosign-signed like `docs-builder`): Astro
  project with the design-system kit (the pilot's `src/components`, `src/layouts`, `src/styles/tokens.css`
  generalised behind `brand.json` tokens), content collections `pages`, `blog`, `newsletter`, `authors`, blog
  index/tag/author routes, `@astrojs/rss`, `@astrojs/sitemap`, redirects map emitter, email renderer (MDX ->
  one-column inline-CSS HTML + plain text, the PRD's bounded template), and `build.js` (metadata-server token,
  rsync semantics, `.manifest.json` with source hash: copied from `modules/docs/image/build.js`). Env:
  `SITE_BUCKET`, `SITE_SOURCE_PREFIX`, `SITE_TARGET_PREFIX`, `SITE_URL`, `NOINDEX`, `BRAND_BUCKET/OBJECT`,
  `FORCE_BUILD`. The builder copies the tenant's `site/` overlay onto the scaffold (content into
  `src/content/*`, `components/` and `pages/*.astro` overrides into `src/`), validates against the schemas, builds,
  emits `redirects.map` for nginx, uploads.
- **Chart** `module-site`: values follow the `axle-spoke` key contract (`tenant.*`, `platform.*`, `edge.*`,
  `network.*`, `secrets.*`, `module.*`). Renders: `ServiceAccount/module-site` (WI to the tenant GSA, no token),
  `Deployment/site-dev` (nginx-unprivileged + `module-tools` sync sidecar from `modules/docs/sync/sync.sh` +
  oauth2-proxy), `Deployment/site-prod` (nginx + sync), Services, HTTPRoutes (`dev`: `site-dev.<slug>.<domain>`
  under the tenant certificate; `prod`: `www.<slug>.<domain>` plus `site.domains[]` from `spokes/<slug>/site.yaml`,
  e.g. `brightwire.ai`, `www.example.com`, with a `RequestRedirect` route for the non-canonical hosts; section 3.8),
  `HealthCheckPolicy`, `GCPBackendPolicy` (`cdn.enabled: true`, cache policy for `/_astro/*` immutable,
  HTML short TTL), NetworkPolicies (edge ingress; egress metadata + Google APIs; oauth2-proxy -> Keycloak via
  edge address; hooks -> Google APIs; `site-send` -> Mailgun API through the egress proxy allowlist), ConfigMap
  `nginx.conf` (serves `/site/current`, `include redirects.map`, `try_files $uri $uri/ $uri.html`, `/content/images/`
  alias to `media/ghost/`, security headers as in `deploy/site/nginx.conf`), CronJobs `site-build-dev`,
  `site-build-prod`, hooks `-build` (Sync wave -1) and `-verify` (PostSync), `retention.yaml` for uninstall.
- **`module.yaml`**: `hostname.prefix: site-dev` (gated) and `publicHostnames` (prod); `sso.mode: oauth2-proxy`,
  client `site` on realm `client-<slug>` via the hub realm bootstrap hand-off (same as docs);
  `agentToolSurface`: runner + requests in v1, `mcp-site` (read-only) in v1.1; lifecycle as docs (derived cache,
  `backup: none`, `disable` scales to zero and drops HTTPRoutes, `uninstall` needs `retainDataUntil`);
  `profiles: [lite, standard, regulated]`; `channel: candidate`; canary spoke first (M9).
- **Data contract**: bucket `<project>-<slug>-site` (new Terraform `tenant_purposes` entry `site`, or prefixes
  in the existing `docs` bucket; recommendation: a new purpose, because media and built trees will dwarf the
  docs bucket and CDN cache keys are per object) with prefixes `src/` (tenant data, published by CI),
  `media/` (tenant data), `dev/` and `prod/` (derived cache), `email/` (derived), `exports/` (tenant data, PII,
  retention), `.manifest.json` per target. Secrets: `tenant--<slug>--SITE_OAUTH2_COOKIE_SECRET`,
  `tenant--<slug>--keycloak-client-site` (hand-off), `tenant--<slug>--MAILGUN_API_KEY` and
  `tenant--<slug>--MAILGUN_DOMAIN` (P6; brightwire's key exists in the legacy project as
  `platform--brightwire--MAILGUN_API_KEY` and moves by the `secrets-copy.sh` mapping).
- **Terraform**: `site` bucket purpose (storage module, CMEK, versioning); WIF `content_publisher_purposes`
  adds `site`; `edge` module gains `site_custom_domains = { <slug> = { domains = [...], authorization = "lb"|"dns" } }`
  -> one Certificate Manager certificate per spoke domain set (load-balancer authorization by default: the customer
  adds only an A and a CNAME; DNS authorization for zero-downtime cutovers of live sites such as `brightwire.ai`)
  and one certificate-map entry per hostname (exact host -> customer certificate) in the existing map, following the
  tenant-certificate pattern in `terraform/gcp/modules/edge/README.md`. The Gateway already admits any hostname from
  labelled tenant namespaces (`charts/axle-platform/templates/edge/gateway.yaml`) and already redirects HTTP to HTTPS
  for every hostname, so no listener change is needed. Section 3.8 has the design end to end.

Why serve `prod` from the module rather than a GCS backend bucket + LB per tenant (the hub's Option 2): one
edge, one certificate map, Argo-managed HTTPRoutes and NetworkPolicies, nginx-grade redirects (the URL map
can only host-redirect whole prefixes), Cloud CDN through `GCPBackendPolicy`, no per-tenant forwarding rule
(USD ~18/month each) or global-address quota (the legacy project hit the 16-address quota, `memory/2026-09-15.md`).
The built tree still sits in the bucket, so a backend-bucket fallback remains a Terraform-only change.

### 3.2 Content repo: `<slug>-content/site/` (recommended) vs a new `<slug>-site`

| Option | For | Against |
|---|---|---|
| **A. `site/` lane in the existing `<slug>-content`** (recommended) | Seven repos, WIF bindings, `content-publisher@` grants, gitleaks + schema CI and branch protection already exist (`pulse-tenant-content.md`); brand kit already there (`brand/brand.json`); one place personas and runners write; the workflow PRD's runner allowlist is "the tenant content repo, tenant site repo" | The structure check forbids code outside `kiosk/`; must add `site/components/**` and `site/pages/**` as a second reviewed-code allowance; large media inflates the repo (mitigate: `media/` size gate 5 MB/file, 200 MB total, or store originals in the bucket via a `media-upload` CI step) |
| B. New `<slug>-site` repo as a full Astro project (what the pilot is) | Zero adaptation for brightwire; freedom per tenant | Per-tenant code fork of the framework (violates M7's "configuration or a tenant content repo, never a code fork"); a second CI/WIF/publisher per tenant; the builder would need GitHub egress and a token (the docs builder deliberately has none); design-system drift across tenants is the Ghost-theme problem again |

Choose A; the brightwire migration converts the pilot's `.astro` pages into `site/pages/*.astro` overrides on
day one (no rewrite), then migrates them to MDX + kit components page by page (a `Website — page to kit`
workflow-board stream), so that later tenants start from the kit only.

### 3.3 Targets, promotion and the human gate

| Target | Source | Trigger | Serving | Indexing |
|---|---|---|---|---|
| `dev` | `src/main/<sha>/` published by content CI on every merge to `main` | CI writes `src/main/.manifest.json`; Sync hook on install; CronJob every 15 min rebuilds when the source hash changes (docs module behaviour) | `site-dev.<slug>.axle.example.com`, oauth2-proxy on realm `client-<slug>` (groups `site-editors`, `pulse-admins`, `pulse-viewers`); in-namespace `site-dev-nginx` for personas | always `NOINDEX=on`, `robots Disallow: /`, `X-Robots-Tag` header from nginx |
| `prod` | `src/release/<tag>/` published by content CI on a release tag `site-v<YYYYMMDD>-<sha8>` | Release tag created by the Control API on approval of a `site-publish` request; CronJob every 15 min rebuilds from the promoted snapshot (scheduled posts appear when `pubDate` passes) | `www.<slug>.axle.example.com` (tenant certificate) plus the spoke's `site.domains` on the edge, CDN | `NOINDEX=off`, `SITE_URL=https://<canonical host>`; non-canonical hosts (www or apex, and the default hostname once a custom domain is live) 301 at the edge by a `RequestRedirect` HTTPRoute (3.8.1) |

Promotion flow (workflow PRD D2(b), O4, O6; Control API `requests` state machine):

1. The owner persona moves the card to `Human Review` with `## Decision needed`: dev URL, snapshots, QA and
   critic verdicts, cost; one Threads post mentioning the named human (the "card mention").
2. The human answers `publish` in the thread or in Pulse. The persona (or Pulse on the human's behalf) creates
   `POST /api/tenants/<slug>/requests {kind: "site-publish", payload: {sha, hostnames, cardUrl, approvalRef}}`.
   `site-publish` is **not** in `policies/delegation.yaml` `agentApprovable`, so a persona approval moves it to
   `needs-human`; the human approval is recorded by the hub token with `approver: {kind: human, identity, ticket}`
   (today) or by Pulse with the tenant admin's SSO identity (Control API follow-up, section 8).
3. On `approved`, the Control API creates the GitHub release/tag `site-v...` on `<slug>-content` at `sha` with the
   GitHub App (it already holds repo-scoped installation tokens for fleet PRs and runner claims), audits
   `site.published {sha, tag, hostnames, approvedBy}` and posts to the card. Alternative if we prefer Jobs over
   API-side git writes: a runner with a new `tag` op. Recommendation: API-side tag; it is one API call and keeps
   runners for PRs only.
4. Content CI (`on: release`) publishes `src/release/<tag>/` and its manifest; `site-build-prod` builds and
   uploads `prod/`; the sync sidecars swap the served tree atomically (`sync.sh`: never swaps in a tree without
   `index.html`); the `-verify` hook checks canonical host, robots, sitemap, `/rss/`, a sample of redirects, and
   posts the result to the Control API; the persona mirrors it on the card and moves it to `Published` with the live URL.
5. Rollback: approve a `site-publish` for the previous `sha` (re-tag), or `site.forceBuild` from the previous
   release prefix; both leave an audit record.

### 3.4 Blog

Collection `blog` (pilot schema plus `author`, `heroImage`, `canonical?`, `updatedDate?`); routes `/blog/`,
`/blog/<slug>/`, `/blog/page/<n>/`, `/blog/tag/<tag>/`, `/blog/author/<author>/` (optional per `site.yaml`),
`/rss/` and `/blog/rss.xml` via `@astrojs/rss`, OG image per post (static generator at build), reading time,
prev/next. Drafts (`draft: true`) and future `pubDate` are excluded per build; the prod CronJob makes
scheduling work without a runtime. Slug policy: Ghost served posts at `/<slug>/`; the target is `/blog/<slug>/`
with a generated 301 for each imported slug (or keep root slugs per tenant via `site.yaml blog.basePath`).

### 3.5 Newsletter: options and recommendation

Facts: no tenant has a Ghost newsletter today; brightwire's Ghost is wired to Mailgun (`smtp.mailgun.org`,
`bulk_email__mailgun__domain=brightwire.ai`, `platform--brightwire--MAILGUN_API_KEY`); the Axle platform relay
is the same Mailgun account over SMTP (`platform--mail--SMTP_*`, `docs/runbooks/platform-mail.md`); SPF for
`brightwire.ai` already includes `mailgun.org`; tenant from-addresses on other domains need their own Mailgun
sending domain plus SPF/DKIM (runbook "From addresses").

| Option | Subscriber store | Send | Unsubscribe / compliance | Analytics | Assessment |
|---|---|---|---|---|---|
| **1. Mailgun Messages API + Mailing Lists** (recommended) | Mailgun list `news@<mg domain>` per tenant; weekly `GET /v3/lists/<list>/members` export to `exports/` in the tenant bucket (schema from the hub PRD: `email, created_at, source, consent_state, unsub_at`) | One API call per issue: `POST /v3/<domain>/messages` to the list address with `%recipient.*%` variables; from a module Job with the tenant key; template = the builder's rendered `email/<issue>.html` + `.txt` | Mailgun-hosted `%unsubscribe_url%` and `List-Unsubscribe` headers; unsubscribed members flagged in the list and in the export | Events API (delivered, opened, clicked, unsubscribed, complained, bounced) -> Pulse dataset via a producer CronJob | One vendor already in place, one credential per tenant, no backend on the site; list features are basic (no segments beyond variables, no A/B); signup needs a small endpoint (P6) |
| 2. Resend Audiences + Broadcasts | Resend contacts | Broadcast API from a Job | Resend-managed unsubscribe | Resend dashboards/webhooks | The hub PRD's choice for the sandbox spike; better UI and templates; a second vendor and a second DNS/DKIM setup per tenant domain; free tier limits |
| 3. Keep Ghost as the newsletter engine (side door) | Ghost members | Ghost bulk email | Ghost portal | Ghost analytics | Keeps MySQL, the Ghost pods and two auth systems alive for a feature nobody uses today; rejected as the target |
| 4. Platform SMTP relay only, per-recipient sends from a Job | our own table (bucket CSV) | SMTP loop | we build unsubscribe endpoint + storage | none | Cheapest, but re-implements list management and compliance; rejected |

P0 checks before locking option 1: Mailgun plan limits on the account (lists count, members, monthly volume),
whether list-unsubscribe handling is enabled for the domain, per-tenant sending-domain onboarding effort
(`mg.tenant-c.com` needs the customer's DNS), and CAN-SPAM footer content (physical address) per tenant
in `site.yaml`. If the account cannot host per-tenant lists cleanly, fall back to option 2 for tenants and keep
option 1 for brightwire.

Authoring: `site/newsletter/issue-NNNN.mdx` is the single source; the builder renders the web archive page
(`/newsletter/<slug>/`, optional `noindex` per issue) and `email/issue-NNNN.{html,txt}`; the dev target shows an
"email preview" page for humans; a `site-send` Job is dispatched only by an approved `newsletter-send` request
(same gate shape as `site-publish`; the send record lands on the card).

### 3.6 Media, redirects, SEO

- Media: `site/media/**` published to `media/`; the builder pulls it into `public/media/`; Astro `<Image>` for
  responsive variants; nginx `Cache-Control: immutable` for hashed assets; Ghost images copied from
  `gs://<slug>-ghost-assets/` (`content/images/...`) into `media/ghost/...` and rewritten in imported MDX; nginx
  alias keeps `/content/images/*` URLs alive.
- Redirects: `site/redirects.yaml` (`from, to, code, external?`) -> `redirects.map` (nginx `map $request_uri`)
  plus Astro `redirects` for HTML meta fallbacks; seeded by the migration tool from the Ghost export (`/<slug>/` ->
  `/blog/<slug>/`, `/tag/<t>/` -> `/blog/tag/<t>/`, `/author/<a>/` -> `/blog/`, `/rss/` kept, `/sitemap.xml` ->
  `/sitemap-index.xml`, `/ghost/*` -> 410 after decommission); the verify hook curls every entry.
- SEO: canonical and sitemap from `SITE_URL`; `robots.txt` per target; `X-Robots-Tag: noindex` header on dev;
  JSON-LD `Organization`/`Article`; analytics snippet from `site.yaml analytics` (GA4 or Plausible) only on prod.

### 3.7 Agent tool surface (M8)

v1: no MCP server. Personas author through runner PRs (tenant-scoped runner route from the workflow PRD C1,
repo allowlist = `<slug>-content`) and request publication through `requests`. Skills: `website-change` and
`content-calendar` (workflow PRD 7.1, marketing pack) rewritten around this module; `ghost-cms` retired.
v1.1: `mcp-site` read-only tools on the governed gateway: `site_status` (dev/prod manifests, build times),
`site_preview_url`, `site_redirect_check(path)`, `site_lighthouse(url)` (runs the builder image's Lighthouse
CLI as a Job and returns scores), `newsletter_render_preview(issue)`. Nothing writes; writes are PRs and requests.

### 3.8 Custom domains per spoke (added v0.2)

Facts checked read-only on 2026-09-21: the Axle edge has one global address, `axle-edge-ipv4` = `192.0.2.20`, and
**no IPv6 address** (`gcloud compute addresses list --project example-project-b`); the per-tenant certificates
`axle-edge-tenant-<slug>` (`<slug>.axle.example.com`, `*.<slug>.axle.example.com`) are
**ACTIVE for all eight tenants** and the `*.<slug>.axle.example.com` A records exist in the `axle` zone (the
"Open needs-apply" note in `terraform/gcp/modules/edge/tenants.tf` is stale); the platform Gateway's HTTP listener
carries a hostname-less `RequestRedirect` to HTTPS (`charts/axle-platform/templates/edge/httproute-https-redirect.yaml`),
so any hostname reaching the edge on port 80 is redirected with no per-tenant work; the governed gateway runs
`cloudflare` (all eight tenants, writes on, `cf_delete_record` destructive tier) and `aws` (canary, tenant-c;
Route 53 list/get/upsert, `aws_route53_delete_record` destructive tier) per `your-org-fleet/hub/values.yaml`
`mcp.servers` and `services/mcp/{cloudflare,aws}/tools.yaml`. Public DNS today: `tenant-a-energy.com` is on NameBright
nameservers (`nsg1/nsg2.namebrightdns.com`), A/AAAA to two AWS addresses that answer HTTPS 404 (parked; TXT
`v=spf1 -all` and an Afternic verification, no MX, no CAA); `tenant-c.com` is on Route 53, A -> the legacy
Ghost ingress `192.0.2.40`; `brightwire.ai` is in legacy Cloud DNS (3.8.7). None of the three publishes CAA.

#### 3.8.0 Default hostname per spoke

Every spoke with the module enabled is served without any customer DNS:

| Target | Hostname | Certificate | DNS |
|---|---|---|---|
| `dev` (gated, noindex) | `site-dev.<slug>.axle.example.com` | tenant certificate `axle-edge-tenant-<slug>` (`*.<slug>.axle.example.com`) | `*.<slug>.axle.example.com` A -> edge (exists) |
| `prod` (public) | `www.<slug>.axle.example.com` | same | same |

Recommendation: **`www.<slug>.axle.example.com`** (prod) and `site-dev.<slug>.axle.example.com` (dev), not the
v0.1 flat form `<slug>-site.axle.example.com` / `<slug>-site-dev.axle.example.com`:

- The only argument for the flat form was that it fits the shared single-level wildcard; the tenant certificates are
  ACTIVE, so that argument is gone.
- It is the CNAME target the customer's `www` points at, and reads as what it is:
  `www.tenant-a-energy.com CNAME www.tenant-a-energy.axle.example.com`. The flat form would give `www CNAME tenant-a-energy-site.axle...`.
- It keeps the site inside the tenant subtree, which the edge README names as the convention once tenant
  certificates exist (`boards.<slug>.<domain>`) and which is delegable per tenant later; the flat form is the legacy
  `tenant-a-energy-site.example.com` shape that this migration retires.
- `www` is what visitors and search engines expect of a website host. The tenant apex `<slug>.axle.example.com`
  stays reserved (the module may serve a 301 from it to `www`; default off).
- Cost: the site is the first module on the subtree convention while the others are still flat. Nothing depends on
  it (the dev gate's Keycloak redirect URI is created with the module). The v0.1 hostnames are replaced throughout
  this plan (`www.canary.axle.example.com`, `site-dev.brightwire.axle.example.com`, ...).

#### 3.8.1 Declaration -> Terraform -> HTTPRoute -> redirects

**Fleet declaration** `spokes/<slug>/site.yaml`, a new optional per-module values file. The bootstrap's module
Application template gains `valueFiles: [spokes/<slug>/site.yaml]` with `ignoreMissingValueFiles: true`
(generalising the `pulse-values.yaml` precedent to `spokes/<slug>/<module>.yaml`); fleet CI validates it against
`schemas/site-values.v1.json`, checks that domains are unique across `spokes/*/site.yaml` and rejects any name under
`axle.example.com` (platform namespace).

```yaml
site:
  domains: [tenant-a-energy.com, www.tenant-a-energy.com]   # empty = default hostname only
  canonical: apex              # apex | www; SITE_URL and every redirect target follow it
  certificate:
    authorization: lb          # lb (default) | dns   (3.8.1 table)
  defaultHostname: redirect    # serve (until DNS moves) | redirect (301 to canonical once live)
  hsts: { maxAge: 31536000, includeSubDomains: false, preload: false }
  dns:
    provider: manual           # manual | cloudflare | route53 | clouddns; who holds the zone (3.8.3)
```

**Terraform** (axle): new `terraform/gcp/modules/edge/custom_domains.tf` and a checked-in
`terraform/gcp/envs/example-cloud/site-domains.auto.tfvars.json` (domains are not secrets, the PR diff is the
review artifact; the gitignored `terraform.tfvars` is untouched). Variable
`site_custom_domains = map(object({ domains = list(string), authorization = optional(string, "lb") }))`, keyed by
slug, mirrored from `site.yaml` by the same PR discipline as `tenant_slugs`. Per slug it creates:

- `google_certificate_manager_certificate.site[slug]` = `axle-edge-site-<slug>`, `managed.domains = domains`;
  `dns_authorizations` only when `authorization = dns`; `create_before_destroy` so a domain-list change never leaves
  a hostname without a certificate;
- `google_certificate_manager_dns_authorization.site[slug]` (dns only) for the apex; one authorization covers
  `<apex>` and `*.<apex>`, so `www` needs no second record; output `site_dns_authorization_records` is the CNAME to hand over;
- one `google_certificate_manager_certificate_map_entry.site_host["<slug>/<host>"]` per hostname
  (`axle-edge-site-<slug>-<host-with-dashes>`, exact hostname -> customer certificate) in the existing
  `axle-edge-certmap`: the Gateway annotation does not change and `google_certificate_manager_certificate.edge` is
  never touched (edge README rule 4);
- outputs `site_certificates` (slug -> name, domains, state) for verification. No A records: the zone is the customer's
  (3.8.3 covers zones we hold).

**Certificate authorization: recommend load-balancer authorization as the default.**

| | Load-balancer authorization (`lb`, default) | DNS authorization (`dns`) |
|---|---|---|
| Customer records | A + CNAME only (3.8.2) | A + CNAME + one `_acme-challenge.<apex>` CNAME that must stay for renewals |
| Provisioning | starts once the hostname resolves to `192.0.2.20` and the map entry exists; typically minutes, occasionally longer; **until ACTIVE, HTTPS on that hostname fails** (the LB presents another certificate) | certificate ACTIVE before any traffic moves, then DNS flips: zero-downtime |
| Apex / wildcard | apex fine; every hostname listed explicitly (apex and `www`); no wildcards | `*.<apex>` allowed; apex and `www` covered by one authorization |
| Coupling | ties the certificate to this edge (acceptable: one edge) | portable across load balancers |
| Fits | domains with no live site (Tenant A), tenants who accept a same-day window | cutover of a live site (`brightwire.ai`, `tenant-c.com`) |

Default `lb`; `dns` for live cutovers. Both yield the same map entries; switching is a certificate replacement
(create new, repoint entries, delete old, which `create_before_destroy` sequences).

**Module chart** (HTTPRoutes in `spoke-<slug>`, HTTPS listener; the Gateway already admits any hostname from
labelled tenant namespaces):

- `site-prod`: `hostnames: [<canonical>]`, plus `www.<slug>.axle.example.com` while `defaultHostname: serve`
  -> Service `site-prod`.
- `site-prod-redirect`: `hostnames: [every non-canonical domain]` plus `www.<slug>.axle.example.com` when
  `defaultHostname: redirect`; one rule, `RequestRedirect {hostname: <canonical>, statusCode: 301}`, path and
  query preserved. The redirect happens at the edge (no request reaches nginx); nginx only knows `SITE_URL`.
  HTTP->HTTPS is the platform route, so `http://www.tenant-a-energy.com/x` -> `https://www.tenant-a-energy.com/x` -> 301
  `https://tenant-a-energy.com/x`.
- Hostname hijack control: a spoke could claim another spoke's domain by HTTPRoute. Hostnames come only from
  `site.yaml` (fleet, human-merged, CI uniqueness), and Gateway API resolves a hostname conflict in favour of the
  older route and reports it in route status; the verify hook fails on a route that is not `Accepted`.
- HSTS: `Strict-Transport-Security: max-age=31536000` on prod; `includeSubDomains` **off by default** on customer
  domains (they may run non-HTTPS subdomains or mail hosts); the docs-public variant's `includeSubDomains` is not
  copied; `preload` opt-in per tenant. `dev` sends no HSTS (it sits under our domain and is gated).
- CDN: `GCPBackendPolicy` cache keys include the host; the redirect route never caches a body.

#### 3.8.2 What the customer receives

For `domains: [tenant-a-energy.com, www.tenant-a-energy.com]`, canonical `apex`, `authorization: lb`, the card carries this
table verbatim:

| Type | Host | Value | TTL | Note |
|---|---|---|---|---|
| A | `@` (`tenant-a-energy.com`) | `192.0.2.20` | 300 | the Axle edge; A is the only apex record type without provider ALIAS/ANAME support |
| CNAME | `www` | `www.tenant-a-energy.axle.example.com.` | 300 | the tenant default hostname; resolves to the same address; an edge move later needs no second customer change for `www` |
| (delete) | `@`, `www` | any AAAA | | the edge has no IPv6 address; a stale AAAA sends IPv6 clients to the old host (`tenant-a-energy.com` has two AAAA today) |
| CAA (only if the zone has CAA) | `@` | must permit `pki.goog` | | none of the three domains publishes CAA today |
| CNAME (only `authorization: dns`) | `_acme-challenge` | `<id>.<n>.authorize.certificatemanager.goog.` from `terraform output site_dns_authorization_records` | 300 | keep permanently (renewals) |

IPv6 follow-up (P0 check, not blocking): reserving `axle-edge-ipv6` and adding it as a second `NamedAddress` on the
Gateway would let customers keep AAAA; confirm that `gke-l7-global-external-managed` accepts an IPv6 named address
on this cluster version. Until then the instruction is "no AAAA".

#### 3.8.3 DNS automation where we hold the zone

| Zone lives at | Path | Persona | Human |
|---|---|---|---|
| Cloudflare | `mcp-cloudflare` `cf_upsert_record` (all eight tenants) | posts the record table on the card under `## Decision needed`; calls upsert after the human replies `apply`; `cf_delete_record` is destructive tier (gated) | approves (ADR-006 "DNS" row: Casey at Stage 1; tenant admin via Pulse later) |
| Route 53 (`tenant-c.com`) | `mcp-aws` `aws_route53_upsert_record` (canary, tenant-c) | same | same; the credential is the tenant's own AWS account |
| Cloud DNS in the Axle project (zones we run) | Terraform `modules/dns` `dns_records` or a second zone instance; records in git; no MCP needed | drafts the needs-apply PR | Casey applies |
| Cloud DNS in the legacy project (`brightwire-ai`) | `gcloud dns record-sets ...` by Casey / Claude Code (no Terraform there) | drafts the exact one-line commands into `casey-actions.md` | executes |
| Squarespace Domains, NameBright (`tenant-a-energy.com` today), other registrar panels | **no MCP server and no API we use: gap.** Manual entry of the 3.8.2 table in the registrar panel, or delegate the zone to one of the rows above | drafts the table and the panel steps | enters records, or changes nameservers |

Recommendation for domains Casey owns (`tenant-a-energy.com`): delegate the zone to Cloud DNS in the Axle project
(Terraform zone `tenantaenergy-com`, records in git). The zone holds only A/AAAA and two TXT records today, so the
export is trivial, and the customer-DNS step becomes a needs-apply PR. Customer-owned zones stay where they are.

Card shape: `Website: custom domain <domain>` with four checklist steps, each carrying the exact command or record:
1) domain declared (fleet PR), 2) Terraform applied (needs-apply), 3) DNS records (3.8.2 table; MCP write after
human `apply`, or manual), 4) verification (3.8.5). Skill `website-domain` (marketing pack) holds the template.

#### 3.8.4 Needs-apply flow (a domain add today and later)

1. Fleet PR: `spokes/<slug>/site.yaml` gains the domains (opened by a runner from the card, or by Casey). Reviewer
   persona checks schema and uniqueness; a human merges (`site.yaml` is not in ADR-006's routine path list; add it at Stage 2).
2. Axle needs-apply PR: the `site-domains.auto.tfvars.json` entry, title `needs-apply(edge): site domains for <slug>`,
   body cites the fleet PR. Terraform is a core path (ADR-006 Stage 3 rule): approver Casey; applier Casey or Claude
   Code from the coordinator seat. `terraform plan -target=module.edge` must show only `site[...]` additions (one
   certificate, one map entry per hostname, plus one authorization and its output when `dns`) and no change to
   `google_certificate_manager_certificate.edge` or any tenant certificate.
3. Argo syncs the HTTPRoutes on the fleet merge. Doing this before the certificate is ACTIVE is harmless: the hostnames
   carry no traffic until DNS moves.
4. DNS (3.8.3), then verification (3.8.5); the card moves to `Published` with the live URL.

Later (ADR-006 Stage 3): a scoped Terraform runner runs `plan` in PR CI and a named human applies; `site_custom_domains`
is the first Terraform input personas may propose, because it creates no IAM, no network policy and touches no
live certificate.

#### 3.8.5 Verification (verify hook and card checklist)

- Certificate: `gcloud certificate-manager certificates describe axle-edge-site-<slug>` -> `managed.state: ACTIVE`,
  no `provisioningIssue`; `openssl s_client -servername tenant-a-energy.com -connect 192.0.2.20:443` presents the
  customer certificate.
- HTTPS and redirects: `curl -sI https://tenant-a-energy.com/` 200 `text/html`; `https://www.tenant-a-energy.com/x?y` -> 301
  `location: https://tenant-a-energy.com/x?y`; `http://tenant-a-energy.com/` -> the platform's HTTPS redirect;
  `https://www.tenant-a-energy.axle.example.com/` -> 301 canonical when `defaultHostname: redirect`.
- Canonical and sitemap: every page `<link rel="canonical" href="https://tenant-a-energy.com/...">`; `/robots.txt`
  `Sitemap: https://tenant-a-energy.com/sitemap-index.xml`; every sitemap URL on the canonical host (the defect live on
  `brightwire.ai` today, 1.3); `/rss/` valid.
- Headers: `strict-transport-security: max-age=31536000` (no `includeSubDomains` unless opted in), `x-robots-tag`
  absent on prod, present on dev.
- DNS from outside: apex A = edge, `www` CNAME chain ends at the edge, no AAAA; HTTPRoute `Accepted=True` with no
  conflict condition; CDN `age`/`via` headers on `/_astro/*`.
- Human: Search Console property and sitemap submission.

The module `-verify` hook runs the curl set against every hostname in values and posts the result to the Control API;
the persona mirrors it on the card.

#### 3.8.6 Removal and rollback

- Cutover rollback: DNS back to the previous host (TTL 300, minutes). The module keeps serving the default hostname;
  nothing else changes. The previous host stays alive for the soak (24-72 h).
- Removing a domain, in this order: 1) customer DNS points elsewhere or the domain is retired; 2) fleet PR removes it
  from `site.yaml` (HTTPRoute hostnames drop; `defaultHostname` back to `serve`); 3) needs-apply removes the map
  entries and certificate (`plan` shows destroys only for `site[<slug>]` resources; no data involved). Removing before
  DNS moves gives visitors TLS errors; keep the map entries a week after DNS moves for stale resolvers.
- Never delete `axle-edge-cert` or a tenant certificate in the same change; the plan review checks that.
- Certificate stuck `PROVISIONING` under `lb`: the hostname does not resolve to the edge from public resolvers, a
  stray AAAA, or CAA; fallback is `authorization: dns`.

#### 3.8.7 `brightwire.ai` specifically

Today (checked): the zone is Cloud DNS `brightwire-ai` in the **legacy project** `example-project-a`
(`ns-cloud-d{1..4}.googledomains.com`), about 95 records: apex and `www` A -> `192.0.2.30` (global LB
`brightwire-lb-forwarding-rule-prod` -> `brightwire-lb-https-proxy-prod`, managed cert `mcrt-96eccb2f`, URL map
`brightwire-lb-url-map-prod` -> backend bucket `brightwire-site-prod-backend`, Cloud CDN); `new` A -> hub VM Caddy
`192.0.2.10` -> Cloud Run `afs-pilot-site`; `brightwire-site-dev`, `tenant-a-energy-site-dev`, `tenant-c-site-dev`
A -> hub VM; MX/SPF/DKIM (Google Workspace + Mailgun); the `axle` NS delegation; `auth`; every legacy tenant ingress
host (`<slug>-<module>.brightwire.ai` -> legacy ingress addresses); `gcp-admin-*`, `ops-*`, `pattern-hive`. No CAA.

1. P0 hotfix on the legacy path: unchanged, independent, still awaiting Casey's go (section 8).
2. Cutover (P4): `spokes/example/site.yaml` `domains: [brightwire.ai, www.example.com]`,
   `certificate.authorization: dns` (live site, zero-downtime). Casey adds `_acme-challenge.example.com CNAME <terraform output>`
   in the legacy zone (one `gcloud dns record-sets create` line in `casey-actions.md`); certificate ACTIVE; parity
   check against the module with `curl --resolve brightwire.ai:443:192.0.2.20`; then apex A -> `192.0.2.20`
   and `www` A replaced by `CNAME www.brightwire.axle.example.com.`; `/blog/*` is now served by the module (the
   LB's host redirect goes with the LB); 24-72 h soak; rollback = A records back to `192.0.2.30`.
3. Retire after the soak: `brightwire-lb-forwarding-rule-prod`, `brightwire-lb-https-proxy-prod`,
   `brightwire-lb-url-map-prod`, `brightwire-site-prod-backend` (keep `gs://brightwire-site-prod` 30 days),
   `mcrt-96eccb2f` and the LB's global address; Cloud Run `afs-pilot-site`; hub-VM Caddy vhosts `new.example.com`
   and the three `*-site-dev.example.com`; DNS records `new`, `*-site-dev`, `dev`, `dev-static`, then
   `your-org-blog` after its 301 soak.
4. Zone move (separate needs-apply, later): the zone also serves every legacy tenant host and mail, so it moves
   only after the tenant cutovers. Terraform `modules/dns` second zone `brightwire-ai` in `example-project-b` with records
   in git (`dns_records`), `gcloud dns record-sets export` from legacy -> import, verify against the new nameservers,
   then the registrar nameserver change (registrar panel, manual; if the registrar is Squarespace Domains, ex-Google
   Domains, see the 3.8.3 gap row), legacy zone kept read-only for a week, then deleted. The `axle` delegation moves with it.

## 4. Agent workflow

Board: the tenant's standing `Website` workflow board (`Backlog · This Week · In Progress · Review · Published`)
and project boards for larger changes (workflow PRD 4.1, Appendix C). One card = one change.

1. **Author.** Owner persona (marketing pack, e.g. `sophia-marketing`) writes the card brief
   (WHAT/WHY/WHERE/VERIFY/BUDGET). For content the persona requests a runner:
   `POST /api/tenants/<slug>/runners {repo: "<owner>/<slug>-content", title, body: <card URL + plan path>, task: {kind: "edit", ops: [{op: "write", path: "site/blog/<slug>.mdx", content}, {op: "write", path: "site/media/<file>"...}]}, review: true}`.
   Today's runner writes text content <= 64 KiB per request (binary media goes through a CI upload step or the
   bucket directly; P0 item). Design-system or `.astro` override changes go through a hub-side PR to
   `modules/site` (platform code, M11) or a reviewed `site/components/` PR flagged `layout` for CODEOWNERS.
2. **Review.** Content CI on the PR runs gitleaks, schema validation (frontmatter against the published
   `site-content.v1` schema in `axle/schemas`), a scaffold build of the changed collections, link check and the
   Lighthouse/axe budget on the changed pages (the PRD §5a numbers), and posts the report. `axle-reviewer`
   reviews routine content paths (`site/blog/**`, `site/newsletter/**`, `site/pages/**` MDX) and may auto-merge on
   green CI (O6 default); `site/components/**`, `site/pages/*.astro`, `site/site.yaml`, `site/redirects.yaml` require
   a human reviewer (CODEOWNERS). The persona runs `cross-review` (different model family) for R1 changes and
   the marketing craft chain (`marketing-design-qa`, `marketing-adversarial-critique`) against the dev URL after
   merge; results are `## VERIFY_RESULTS` on the card.
3. **Preview.** Merge -> CI publish -> dev build (p50 target <= 15 min, the PRD's deploy-health metric). The
   persona posts the dev URL and 1440/390 snapshots (screenshot tool against `site-dev-nginx`) on the card.
   Humans open `https://site-dev.<slug>.axle.example.com/...` with tenant SSO.
4. **Publish.** Card -> `Human Review`, mention the named human (D2(b)); approval -> `site-publish` request ->
   release tag -> prod build -> verify -> `Published` with the live URL (section 3.3).
5. **Newsletter.** Same loop; the issue's dev preview includes the rendered email; `newsletter-send` request
   after human approval; send record and Mailgun message id on the card; analytics land in Pulse a day later.
6. **Stalls and cost.** The `project-checkin` loop (workflow PRD 4.6) pages on `Human Review` older than the
   threshold; runner spend counts against the card's `BUDGET`.

## 5. Migration per tenant

### 5.1 Tooling (built once, `axle/tools/site-migrate/`)

- `ghost-export.mjs`: Ghost Admin API (`GET /ghost/api/admin/posts/?formats=html,lexical&include=tags,authors&limit=all`,
  `/pages/`, `/tags/`, `/authors/`, `/members/?limit=1` for the count, `/redirects/download/`, `/settings/`) with
  the tenant's `GHOST_ADMIN_API_KEY` from Secret Manager (read only; alternative: the `gcloud sql export sql` of
  `ghost_<slug>` per `your-org-fleet/docs/migration/README.md` 5.1 and a reader over the `posts`, `posts_meta`,
  `tags`, `users`, `redirects`, `members` tables). Output: `export/<slug>/{posts,pages,tags,authors}.json`, images list, members count.
- `ghost-to-mdx.mjs`: HTML -> MDX (rehype-parse -> rehype-remark -> remark-mdx), frontmatter (`title, description
  <- custom_excerpt|meta_description, pubDate <- published_at, tags, author, heroImage <- feature_image, draft <- status != published,
  canonical <- canonical_url`), image URL rewrite to `media/ghost/...`, Ghost cards (bookmark, gallery, callout,
  toggle, button) mapped to kit components or plain HTML; a report of unmapped cards.
- `ghost-redirects.mjs`: sitemap URL inventory (`ghost-slugs.json` style) + Ghost `redirects.yaml` -> `site/redirects.yaml`.
- `parity-check.sh`: for every URL in the Ghost sitemaps, the new host must answer 200 (same path) or 301 to a
  200; `/rss/` valid XML; Lighthouse budgets on the top pages; compare against `docs/baseline/` for brightwire.
- Media copy: `gcloud storage rsync gs://<slug>-ghost-assets/content/images gs://<project>-<slug>-site/media/ghost`
  (plus the EC/TENANT_F PVC `content/images` via a one-off read-only pod, coordinator-run, README 12.2).

### 5.2 Order and steps

Order changed in v0.2 (Casey): Tenant A Energy first. It has no live site, no legacy traffic and a domain Casey owns, so
the module, the dev/promotion workflow and the custom-domain path (3.8) are proven where a mistake costs nothing
before `brightwire.ai` moves. The `brightwire.ai` hotfix (step 0) is independent of the order and still awaits Casey's go.

| # | Tenant / step | Work | Human edge |
|---|---|---|---|
| 0 | brightwire hotfix on legacy (P0, independent) | Commit the `astro.config.mjs` fix to `main`; rebuild with `SITE_URL=https://brightwire.ai` and `NOINDEX=off`; rsync to `gs://brightwire-site-prod`; hide `/newsletter/issue-0001/`; confirm canonical and sitemap host | **Awaiting Casey's go** to touch the live bucket (or the hub agent runs `cloudbuild.gcs-deploy.yaml`) |
| 1 | module on canary (P1) | `modules/site` MVP; Terraform `site` bucket + WIF + `edge` `site_custom_domains` (empty); `canary-content/site/` from the kit template; `spokes/canary/modules.yaml` opt-in; dev at `site-dev.canary.axle.example.com`, prod at `www.canary.axle.example.com`; verify hook green | Casey merges the needs-apply PR and applies |
| 2 | tenant-a-energy (P2) | `spokes/tenant-a-energy/modules.yaml` opt-in, `site.yaml` with `domains: []`; site content from the kit template in the tenant content repo (no Ghost import: `ghost_tenant_a` is scaled to zero with no live host); dev at `site-dev.tenant-a-energy.axle.example.com`; run the agent loop drill (card -> runner PR -> dev -> cross-review -> human gate -> `site-publish` -> `www.tenant-a-energy.axle.example.com`); then the custom-domain card: `site.yaml domains: [tenant-a-energy.com, www.tenant-a-energy.com]`, needs-apply (`lb` authorization), DNS per 3.8.2 (today NameBright: manual, or delegate the zone to Cloud DNS in the Axle project per 3.8.3), delete the parked A/AAAA, verify (3.8.5); retire DNS `tenant-a-energy-site.example.com` and `tenant-a-energy-site-dev.example.com` on legacy | Casey signs in to the dev site and approves the drill publish; **Casey hands over DNS only after the dev/promotion workflow is proven on the default hostname**; Casey applies Terraform |
| 3 | brightwire dev + agent loop (P3) | Import the pilot repo into `your-org-content/site/` (pages as `.astro` overrides, content, media, redirects, `site.yaml`); dev live at `site-dev.brightwire.axle.example.com`; blog import (1 post, 1 page from `your-org-blog`), `/blog/` index + RSS; drill with Sophia's team; prod on `www.brightwire.axle.example.com` (`defaultHostname: serve`) | Casey signs in to the dev site; approves the drill publish |
| 4 | brightwire prod cutover (P4) | 3.8.7 steps 2-3: `site.yaml domains: [brightwire.ai, www.example.com]` with `dns` authorization, `_acme-challenge` CNAME in the legacy zone, certificate ACTIVE, parity check against the live site and the Ghost blog, A `brightwire.ai` -> `192.0.2.20` and `www` -> CNAME `www.brightwire.axle.example.com.`, `/blog/*` served by the module, 24-72 h soak, then delete the legacy LB chain, Cloud Run `afs-pilot-site`, Caddy vhosts, DNS `new`/`*-site-dev`/`dev`/`dev-static`, `your-org-blog` (301 during soak, then remove); disable `ghost-prod`, `ghost-dev`, `dev-website` (scale 0, M6 retain); archive `agent-first-site-platform` read-only after the import is verified | Casey: CNAME, DNS move and rollback call (rollback = A records back to `192.0.2.30`), teardown approval |
| 5 | tenant-c (P5) | Port the nine theme pages to kit components (the largest craft job; content specialist persona + `iris-artdirector`); import media (53 MB); Microsoft Bookings and contact embeds; dev review by the customer through their `client-tenant-c` realm; `site.yaml domains: [tenant-c.com, www.tenant-c.com]` with `dns` authorization (live site); Route 53 records via `mcp-aws` `aws_route53_upsert_record` after the customer's `apply` (3.8.3); retire `tenant-c-site*` hosts | Customer sign-off on the dev site; customer approves the DNS records |
| 6 | tenant-d, tenant-f (P6) | Stock-theme sites with 1 post + 1 page each: kit-only sites from the `site/` template, import, dev review, prod on `www.<slug>.axle.example.com` (no customer domain yet; `site.yaml` ready for one), retire `*-site.example.com` with a 301 from the legacy ingress during soak | Tenant admin sign-off |
| 7 | Decommission (P8) | Final `gcloud sql export sql brightwire-ghost-db ... --database=ghost_prod|ghost_dev|ghost_tenant_a|ghost` to the legacy backups bucket and copy to Axle tenant backups; `ghost-*` PVC tars; drop `ghost_*` databases after `retain-data-until`; delete Ghost Deployments/Services/ingress hosts, `ghost-dev-*` CronJobs, Caddy vhosts, `tenant--*--GHOST_*` and `--int--GHOST_DEV_*` secrets (disable first), `*-ghost-assets` buckets after the media import is verified; archive `ghost-theme-*` and `your-org-website` repos; remove `ghost-cms`/`spoke-ghost` skills from packs. **`brightwire-ghost-db` stays until Akaunting moves** (it hosts `akaunting` and `akaunting_tenant_f`) | Casey approves each deletion PR |

## 6. Costs and risks

### 6.1 Costs (estimates; verify in P0 from the billing export)

| Item | Legacy today | Axle target |
|---|---|---|
| Ghost pods (5 running: bw prod+dev, CI, EC, TENANT_F) on Autopilot | ~USD 8-15/month each -> 40-75 | 0 |
| MySQL `brightwire-ghost-db` db-f1-micro + 10 GB | ~USD 10-12/month | 0 for Ghost (instance stays for Akaunting until Books) |
| Ghost PVCs (5 Gi x3, 1 Gi x3) + assets buckets (91 MB) | ~USD 3/month | media in the site bucket: < USD 1/month |
| Production LB for `brightwire.ai` (forwarding rule + CDN) | ~USD 18/month + egress | 0 (shared Axle edge already paid); CDN egress unchanged |
| Cloud Run `afs-pilot-site` + Caddy vhost | ~USD 0-2/month | 0 |
| Site module pods per tenant (dev nginx+sync+oauth2-proxy, prod nginx+sync; 25m/32Mi requests each) | - | ~USD 5-15/month per tenant on Autopilot (pods are tiny; the minimum pod charge dominates); builder Jobs a few minutes per build |
| Certificate Manager certificates (custom domains) | managed certs in the legacy project | first 100 certificates free |
| Mailgun | existing account | volume-based on the existing account; per-tenant sending domain if a tenant wants its own from-address |
| Engineering | - | see section 8 estimates |

Net: roughly cost-neutral to slightly cheaper per tenant, with the LB and MySQL savings offset by module pods.

### 6.2 Risks

| Risk | Mitigation |
|---|---|
| Live SEO damage already in progress (canonical/sitemap point at the noindex pilot) | P0 hotfix on the legacy path before anything else |
| Craft regression when a Ghost theme site (tenant-c's nine bespoke pages) is ported to the kit | Port as `.astro` overrides first, then MDX; customer dev review before DNS; parity check + Lighthouse budgets in the verify hook |
| Ghost export lossiness (lexical cards, galleries, embeds) | Converter reports unmapped cards; manual fix on dev; both `html` and `lexical` formats exported |
| Customer DNS not under our control (`tenant-c.com` on Route 53, `tenant-a-energy.com` on NameBright) and certificate ordering | Load-balancer authorization for domains with no live site (Tenant A); DNS authorization for live cutovers (certificate ACTIVE before the record flips); the legacy host keeps serving until DNS moves; rollback is a DNS revert (3.8.6). Registrar panels without an API (Squarespace, NameBright) stay manual, or the zone is delegated to Cloud DNS in the Axle project (3.8.3) |
| A spoke claims another spoke's domain by HTTPRoute (the Gateway admits any hostname from tenant namespaces) | Hostnames come only from `spokes/<slug>/site.yaml` (human-merged, fleet CI uniqueness); Gateway API keeps the older route on conflict and reports it; the verify hook fails on a non-Accepted route (3.8.1) |
| No IPv6 on the edge; customers with AAAA records (`tenant-a-energy.com` today) | Customer instructions say delete AAAA; P0 checks whether the Gateway accepts an IPv6 named address (3.8.2) |
| Runner limits: `edit` ops only, text <= 64 KiB, no binaries; no tenant-scoped runner route yet | P0 confirms the write path for MDX and a media path (CI upload step or bucket write by a persona tool); the tenant runner route is already on the workflow PRD's Control API list |
| No human edit UI (Keystatic never shipped) | GitHub web editor + PR is the interim path (the hub PRD accepted it as a "power path"); decide Keystatic vs a Pulse MDX editor in P0 (section 7) |
| Newsletter compliance (consent, unsubscribe, physical address) and PII in exports | Mailgun-hosted unsubscribe; `exports/` prefix with retention and tenant-only access; no signup form until double opt-in exists (P6) |
| Two publishing paths during transition (legacy LB bucket vs module) | Freeze the legacy path after P0's hotfix; every later change goes through the content repo |
| Content repo structure check vs `.astro` overrides | Allow `site/components/**` and `site/pages/**` with CODEOWNERS; the builder validates overrides compile |
| Egress: builder needs npm? | No: the builder image vendors `node_modules` like `docs-builder`; tenant overrides cannot add dependencies (a `package.json` under `site/` is rejected) |

## 7. Open questions for Casey

1. **Content location**: `<slug>-content/site/` (recommended) or a separate `<slug>-site` repo per tenant?
2. **Prod serving**: through the Axle edge from the module (recommended) or keep GCS backend buckets + one LB per
   customer domain (the hub's Option 2)?
3. **Blog URL scheme**: `/blog/<slug>/` with 301s from Ghost's root slugs, or keep root slugs to avoid redirects?
4. **Newsletter**: confirm Mailgun lists as the engine (vs Resend), and whether newsletter send (P6) is in scope for
   Ghost decommission or can follow later, given zero newsletters exist today.
5. **Human edit UI**: drop Keystatic (GitHub web editor + PR suffices), ship Keystatic behind a new hub-owned
   GitHub App (human edge: App creation and org OAuth grant), or plan a Pulse "Site" editor that writes PRs through
   the Control API (no GitHub seat for marketers)?
6. **Layout/design-system authority**: CODEOWNERS on `site/components/**`, `site/pages/*.astro`, `site.yaml` = Casey
   for brightwire; for customer tenants, the customer admin or Brightwire?
7. **Which tenants get a site**: brightwire, tenant-c yes; tenant-d and tenant-f (1 post
   each) yes as template sites; tenant-b/tenant-e none? *Answered in v0.2 for tenant-a-energy: yes, and first, with
   `tenant-a-energy.com` (5.2).*
8. **Hostnames**: *Answered in v0.2: the tenant certificates are ACTIVE, so `www.<slug>.axle.example.com` (prod)
   and `site-dev.<slug>.axle.example.com` (dev); the flat `<slug>-site` form is dropped (3.8.0).*
9. **`brightwire.ai` DNS zone**: *Answered in v0.2: records first (apex A and `www` CNAME to the edge, DNS
   authorization CNAME for the live cutover), the zone moves to the Axle project only after the tenant cutovers
   (3.8.7). The records are Casey's one-line `gcloud dns` commands either way.*
10. **Ghost data**: any members/subscribers to preserve (P0 counts them); PII handling for the export.
11. **Per-PR previews**: needed for humans before merge (adds CI build + `/preview/<pr>/` on the dev host), or is
    merge-to-dev enough (recommended for v1, given auto-merge of routine content)?
12. **Immediate hotfix**: may the hub agent (or I, on the legacy path) rebuild `brightwire.ai` with the correct
    `SITE_URL` now, ahead of the module?

## 8. Recommendation and phased plan

Proceed with `modules/site` as designed in section 3, Tenant A Energy first (v0.2), with the P0 research phase the
workflow PRD requires (D5) before cards are cut. P0 gains two items: (i) the `site_custom_domains` Terraform dry run
and (j) the IPv6 named-address check (3.8.2); item (d) becomes a load-balancer-authorization dry run. Estimates are agent-hours of
runner/persona work plus Casey's gates; each phase ends with a `test-spoke`-style report in the fleet docs.

| Phase | Scope | Exit criteria | Estimate |
|---|---|---|---|
| **P0 Research and hotfix** (2-3 days) | (a) Hotfix `brightwire.ai` canonical/sitemap on the legacy path (question 12); (b) Ghost Admin API inventory per tenant: posts, pages, tags, authors, members count, redirects, routes, image counts; (c) content-model gap check against tenant-c's nine pages and the pilot's 30 pages (which need `.astro` overrides vs MDX+kit); (d) Certificate Manager load-balancer-authorization dry run for `tenant-a-energy.com` on the Axle edge (`site_custom_domains`, Terraform plan only; 3.8.1); (e) Mailgun account capabilities (lists, limits, unsubscribe handling, sending domains) and Resend comparison; (f) runner path for MDX + media; (g) cost figures from the billing export; (h) answers to the open section 7 questions; (i) fleet bootstrap `valueFiles` change for `spokes/<slug>/site.yaml` on canary; (j) IPv6 named address on the Gateway (3.8.2) | Revised plan v0.2 with decisions recorded, `docs/plan/site-module-plan.md` updated; a `research.md` per tenant under the fleet migration docs | ~12 agent-hours, 1 Casey review |
| **P1 Module MVP on canary** | `modules/site` (manifest, data contract, chart incl. the `site-prod-redirect` route and `site.*` values, builder image with kit + blog + RSS + redirects + email render, sync, hooks, verify incl. the 3.8.5 checks, chart tests), `schemas/site-content.v1.json`, `schemas/site-values.v1.json`, Terraform `site` bucket purpose + WIF + `edge` `custom_domains.tf` (empty map), fleet bootstrap `valueFiles` for `spokes/<slug>/site.yaml`, content-repo `site/` lane + CI (`canary-content` first), `spokes/canary/modules.yaml` opt-in; dev target gated, prod target on `www.canary.axle.example.com` | Chart tests green; verify hook green on canary; a sample post + issue + redirect visible on dev and prod; Lighthouse budgets met on the template home page; `terraform plan` for a dummy `site_custom_domains` entry shows exactly the expected resources (dry run, not applied) | ~44 agent-hours |
| **P2 Tenant A Energy: first tenant, first custom domain** | Opt-in + `site.yaml`; template site in the tenant content repo; `site-dev.tenant-a-energy.axle.example.com`; `site-publish` request kind + delegation policy exclusion + release tag on approval + content CI `on: release`; skills `website-change`/`content-calendar`/`website-domain` (marketing pack); the Appendix C drill end to end with a runner; then the custom-domain card: `domains: [tenant-a-energy.com, www.tenant-a-energy.com]`, needs-apply (`lb`), DNS hand-over by Casey (or zone delegation to Cloud DNS in the Axle project), verification 3.8.5 | Drill closed with a `Published` card at `www.tenant-a-energy.axle.example.com`; audit shows `site.published`; p50 merge -> dev <= 15 min measured; `https://tenant-a-energy.com` ACTIVE certificate, 200, canonical/sitemap on the custom domain, `www` -> apex 301, HSTS | ~28 agent-hours; Casey approves the drill publish, hands over DNS after it, applies Terraform twice |
| **P3 Brightwire dev + agent loop** | Import the pilot into `your-org-content/site/`; blog import; `site-dev.brightwire.axle.example.com`; drill with Sophia's team; prod on `www.brightwire.axle.example.com` with `defaultHostname: serve` | Drill closed with a `Published` card; parity check green against the live site and the Ghost blog (`curl --resolve` on the module) | ~20 agent-hours, Casey approves the drill publish |
| **P4 Brightwire prod cutover** | 3.8.7: `domains: [brightwire.ai, www.example.com]` with `dns` authorization, `_acme-challenge` CNAME, certificate ACTIVE, DNS move, soak, legacy teardown list from 5.2 step 4, Ghost `ghost-prod`/`ghost-dev` disabled, `your-org-blog` retired | `brightwire.ai` served by the module with canonical/sitemap/RSS correct; Search Console clean after 72 h; legacy LB, Cloud Run and Caddy vhosts deleted | ~8 agent-hours, 3 Casey gates (CNAME, DNS, teardown) |
| **P5 Tenant C** | Theme port to kit, media import, customer dev review, `tenant-c.com` certificate (`dns`) + Route 53 records via `mcp-aws` after the customer's `apply`, DNS move, retire `tenant-c-site*` | Customer sign-off on the record; parity check green; 3.8.5 green on `tenant-c.com`; Ghost disabled | ~30 agent-hours, customer DNS approval + sign-off |
| **P6 Tenant D, Tenant F** | Template sites, imports, `www.<slug>.axle.example.com`, Ghost disabled; `site.yaml` in place with `domains: []` for a later domain | Two tenants published | ~10 agent-hours |
| **P7 Newsletter send path** | `site-send` Job, `newsletter-send` request kind, Mailgun list per tenant, export CronJob, Events -> Pulse dataset, `site-forms` double opt-in endpoint, CAN-SPAM footer in `site.yaml` | One human-gated send to a seed list with unsubscribe working; export CSV with the agreed header in the bucket | ~24 agent-hours |
| **P8 Ghost decommission** | Section 5.2 step 7; skill and secret cleanup; PRD 14.2 data-class row updated (CMS -> site: `none / none / site bucket / oauth cookie, mailgun key`); fleet migration README section 5 CMS row updated; `brightwire.ai` zone move to the Axle project (3.8.7 step 4) once the legacy tenant hosts in the zone are gone | No Ghost workload, database or secret left except the Akaunting instance; `gs://*-ghost-assets` deleted after retention; zone served from `example-project-b` | ~10 agent-hours, Casey approves deletions and the nameserver change |

Not in this plan (recorded non-goals): members/paywall, comments, Astro SSR, a multi-tenant "site factory" UI
beyond the module opt-in, Substack/Medium as a system of record.
