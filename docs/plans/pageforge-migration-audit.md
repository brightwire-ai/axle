# PageForge migration audit (Brightwire spoke)

| Field | Value |
|---|---|
| Date | 2026-10-27 |
| Kind | Read-only audit. No product code in this change |
| Question | Did legacy GCP PageForge content land on the new Brightwire spoke, and have the PageForge improvements been applied to the Axle Pulse module? |
| Axle ref | `main` at `7b9a76e1` |
| Legacy code ref | `brightwire-ai/pulse` `611b7db` (also the image tag on the legacy Brightwire Pulse deploy) |
| Fleet ref | `your-org/fleet-repo` `b710238` |
| Packs ref | `your-org/packs-repo` `75efd03` |

## Headline

PageForge content migration is **partial, and the customer collateral is missing from the new store**. The nine-colour `brand.json` and logo, plus a marketing wiki page that *names* the flagship assets, are in `your-org-content`. The HTML documents, decks, asset folders, CSS brand kits, PDF cache, and trash lived in a different bucket, `gs://brightwire-pageforge-brightwire`, which the 2026-09-21 inventory and bucket rsync never listed. The convention bucket that *was* copied, `gs://brightwire-brightwire-docs`, held **1 object / 206 bytes**.

The improvement list is **not applied as a set**. Of 22 tracked items: **6 done** in the Axle Pulse image (the legacy browser and export fixes, byte-identical with `pulse` `611b7db`), **4 partial**, **12 not done**. The not-done set is the module work: Typst, templates, checks, assets bucket, `mcp-pageforge`, lifecycle skills, and the P0 brochure spike. There is no `modules/pageforge`. Brightwire (and every other spoke) still has `featureFlags.pageforge: false`, and the PDF route still returns 501 because nothing sets `PAGEFORGE_PDF_URL`.

Top gaps: the real document corpus was never copied; PDF/PNG cannot run on Axle; the author skill still tells Diana to call `mcp-pageforge`, which does not exist. Live checks that remain are in section 1.4 (legacy bucket listing, Axle docs bucket listing, gateway PVC search for the brochure PDFs).

---

## How this was checked

Read in this repo: `services/pulse/**/pageforge/**`, `charts/axle-spoke/values.yaml` (Pulse resources and config), `schemas` (no `brand-kit.v2`, no `PAGEFORGE_PDF_URL`), `terraform/gcp/modules/storage/variables.tf`, `tools/migrate/{inventory,export-modules}.sh`, `docs/prd/pageforge-module-prd.md`, `docs/prd/pageforge-collateral-prd.md`, `docs/plan/platform-improvement-backlog.md`, `docs/plan/skill-triage-2026-09-20.md`.

Read through the Control API repo allowlist (GitHub App, read-only): `pulse`, `gcp-admin-docs`, `infra-config`, `your-org-fleet`, `your-org-content`, `pulse-docs-brightwire`, `agent-packs`. Blob SHAs below are `git hash-object` on Axle compared with the Git tree SHA from `pulse` `main`.

`your-org/gcp-admin-portal` and `your-org/openclaw-seed` are outside that allowlist (HTTP 403). The legacy Brightwire deploy was already on `pulse-spoke:611b7db`, which is `pulse` `main`, so the running app is the tree that was compared. The 6,587-line `client-pageforge` skill cited by the collateral PRD was not re-read in this pass.

No `gsutil` or `kubectl` against live projects. Bucket object counts below are from the 2026-09-21 inventory, not a fresh listing.

---

## 1. Content migration

### 1.1 Where legacy PageForge content lived

PageForge source of truth was HTML in a per-spoke GCS bucket, not a database and not git. `gcp-admin-docs` `docs/pageforge/overview.md` (blob `d910427c`) defines the layout:

```text
gs://$PAGEFORGE_BUCKET/
  documents/<slug>.html
  documents/<folder>/<name>.html
  documents/<folder>/assets/<name>/<file>
  documents/<folder>/.keep
  brand-kits/<client>.css
  brand-kits/BRAND.md          # when present
  trash/<ISO-8601>/<slug>.html
```

The same doc says naming drifted, and Brightwire's bucket is `brightwire-pageforge-brightwire`, not the convention name `brightwire-<slug>-docs`. That matches the live legacy ConfigMap:

- `infra-config` `k8s/brightwire/pulse-configmap.yaml`: `PAGEFORGE_BUCKET: brightwire-pageforge-brightwire`, `FEATURE_PAGEFORGE: "true"`, `FEATURE_PAGEFORGE_MOTION: "true"`, `FEATURE_PAGEFORGE_SCENE: "true"`.
- `infra-config` `k8s/spoke-gitops/pulse/overlays/brightwire/pulse-spoke-config-overlay.yaml`: the same bucket name.
- `infra-config` `scripts/spoke/pageforge-spoke.sh` (blob `476172a7`): comment that Brightwire uses `brightwire-pageforge-brightwire`, and that applying the script against the convention bucket would grant IAM on the wrong (empty) bucket. The script's convention bucket is `gs://brightwire-<slug>-docs`. It also seeds `documents/Showcase/tenant-a-2026-outlook.html` from `gs://your-org-ops-workspace/pageforge-seed/Showcase`.

PDF bytes are a cache, not the source. `services/pulse/lib/pageforge/pdf-cache.ts` keys them as `pdf-cache/<slug>.<generation>.pdf` in the same bucket. Rendering was Cloud Run `pageforge-pdf` (Gotenberg 8) in project `example-project-a` (`infra-config` `cloudrun/pageforge-pdf.md`).

Flagship collateral was also on agent disks, which is a second store the bucket listing does not cover. `docs/prd/pageforge-collateral-prd.md`  cites, from the 2026-09-21 export:

- Brochure revision trail under the legacy workspace: `brochure-v2.pdf` … `brochure-v6.pdf`, `brochure-p4c.pdf`, `final.pdf` (2026-06-22).
- Diana canon packs under `agents/diana-designer/workspace/out/` (`ai-control-plane-brochure-v3`, `company-overview-v3`, `hub-spoke-governance`, diagram masters, and others), each with HTML, PDF, `p01.png`, `MANIFEST.md`.
- Workspace byte counts in `your-org-fleet` `docs/migration/inventory-brightwire.md`: Sophia 1,281,839,682 bytes, Diana 155,335,117, Quinton 290,268,377, Iris 78,814,641. Those trees are large enough to hold the packs. The inventory does not break them down by extension.

Motion samples were documented as `documents/samples/motion-deck/*.motion` on every provisioned bucket (`gcp-admin-docs` `docs/pageforge/motion-deck.md`). Templates (`landscape-deck-template.html`, `brand-kit-template.css`, `example-document.html`) lived in the `client-pageforge` skill, not in the bucket (`pageforge-collateral-prd.md` section 2.1).

### 1.2 What the Axle migration copied

The inventory script only records buckets whose names match `gs://${LEGACY_BUCKET_PREFIX}${SLUG}-{docs,datasets,dashboards,filemanager,documenso,ghost-assets,assets,backups}` (`tools/migrate/inventory.sh`). With the prefix that produced the Brightwire table, that is `gs://brightwire-brightwire-docs` and siblings. `gs://brightwire-pageforge-brightwire` does not match, so it was neither counted nor copied.

`your-org-fleet` `docs/migration/inventory-brightwire.md` (generated `20260921T043844Z`), bucket table:

| Bucket | Bytes | Objects |
|---|---:|---:|
| `gs://brightwire-brightwire-dashboards/` | 112,770 | 9 |
| `gs://brightwire-brightwire-datasets/` | 65,505,514 | 11,392 |
| `gs://brightwire-brightwire-docs/` | 206 | 1 |
| `gs://brightwire-brightwire-filemanager/` | 0 | 0 |

`docs/migration/brightwire-data-import.md` records the copy as "Pulse buckets (dashboards 9, datasets 11,392, docs 1, filemanager 0 objects)" into `gs://example-project-b-brightwire-{dashboards,datasets,docs,filemanager}`. `tools/migrate/export-modules.sh` rsyncs the same purpose list (`docs datasets dashboards filemanager documenso`) from `gs://${LEGACY_BUCKET_PREFIX}${SLUG}-${purpose}`. There is no PageForge purpose.

The new spoke points Pulse at that copied docs bucket and leaves PageForge off (`your-org-fleet` `spokes/example/pulse-values.yaml`):

- `pulse.config.docsBucket: example-project-b-brightwire-docs`
- `featureFlags.pageforge: false`
- No `assetsBucket`. No `PAGEFORGE_PDF_URL` (the chart has no such key; confirmed by search of `charts/`).

`your-org-content` (the publisher into that docs bucket and into `gs://example-project-b-brightwire-dashboards/brand/`) contains:

- `brand/brand.json` — nine colours (`primary` `#331956`, `accent` `#fdc65c`), `logo-horizontal-purple.png`, tagline. This is the v1 Pulse kit, not `brand-kit.v2`.
- `brand/` has no `fonts/`, no CSS kit, no `BRAND.md`.
- `documents/` has one file: `documents/wireframes/2026-10-22-website-tranche-b-operating-ledger-wireframe-lock.md` (a website wireframe lock, dated after the migration, Markdown).
- `wiki/marketing.md` names the in-flight assets (AI Control Plane brochure v3, governance one-pager, Sales Overview v2.2, Discovery deck v2.1, Golden Clone Gym) and points at legacy memory. It does not contain the files.
- Code search for `pageforge`, `brochure`, `collateral`, and `html` in that repo finds no PageForge HTML.

A separate demo seed is easy to mistake for this migration. `spokes/{tenant-b,tenant-e,tenant-f,tenant-c,tenant-d}/modules.yaml` say that on 2026-09-21 a Tenant A report under `Showcase/` and PageForge samples under `samples/` were copied into *those* tenants' docs buckets and then excluded from the RAG indexer. That is the hub showcase seed (`gs://your-org-ops-workspace/pageforge-seed/Showcase`), not Brightwire's brochure corpus. Brightwire's own `modules.yaml` does not carry that note.

Agent workspace bytes were exported as gateway state (classes 1–3 plus workspace extra; `tools/migrate/export-state.sh`, archive `gs://example-project-b-brightwire-backups/legacy/20260921T043732Z/` for class 5). `relabel-legacy-memory.sh` moves `MEMORY.md` and `memory/` under `legacy/`. It does not extract HTML or PDF into the PageForge bucket. Whether the brochure files are still on the spoke gateway PVC is a live check (section 1.4). They are not in git.

### 1.3 Inventory

| Item | Legacy location | New location | Status |
|---|---|---|---|
| Brightwire HTML documents and decks (the PageForge corpus) | `gs://brightwire-pageforge-brightwire/documents/` (legacy ConfigMap; project `example-project-a`) | Pulse on the new spoke reads `gs://example-project-b-brightwire-docs/documents/`. Content repo `documents/` has one post-migration Markdown wireframe | **missing** from the new store. **unknown** how many objects the legacy bucket still holds (it was outside the inventory) |
| Per-document assets | `documents/<folder>/assets/<doc>/` in the same bucket | not in `your-org-content` | **missing** / **unknown** on the legacy bucket |
| CSS brand kit and `BRAND.md` | `gs://brightwire-pageforge-brightwire/brand-kits/` | `your-org-content/brand/` has `brand.json` + one PNG, no CSS and no `BRAND.md` | **missing** |
| PDF render cache | `pdf-cache/<slug>.<generation>.pdf` in the PageForge bucket | not part of the docs-bucket rsync | **missing** (cache is reproducible only if the HTML and a PDF service both exist) |
| Soft-deleted docs | `trash/<ISO-8601>/` in the PageForge bucket, 30-day lifecycle from `pageforge-spoke.sh` | not copied | **unknown** (may already have aged out on the legacy bucket) |
| Convention docs bucket | `gs://brightwire-brightwire-docs/` — 1 object, 206 bytes on 2026-09-21 | `gs://example-project-b-brightwire-docs/` via `export-modules.sh` | **migrated**, and it was not the PageForge corpus |
| Pulse brand kit v1 | legacy content / dashboards `brand/` | `your-org-content` `brand/brand.json`, `brand/logo-horizontal-purple.png`, published to `gs://example-project-b-brightwire-dashboards/brand/` | **migrated** (v1 colours and logo only) |
| Marketing narrative (asset names, pipeline, gates) | Sophia memory, cited by the collateral PRD | `your-org-content` `wiki/marketing.md`; process notes also in `pulse-docs-brightwire` `docs/marketing/` | **migrated** as prose. Files named there are not in the repo |
| Flagship brochure PDFs and Diana `out/` packs | gateway workspace (inventory workspace bytes; PRD paths under `~/axle-migrate/brightwire/state/latest/tree/`) | spoke gateway PVC if `import-state.sh` kept the binaries; class-5 archive `gs://example-project-b-brightwire-backups/legacy/20260921T043732Z/`; operator tree `~/axle-migrate/brightwire/state/latest` (not in git) | **unknown** until the PVC and the export tree are listed. **missing** from PageForge storage and from `your-org-content` |
| Motion-deck samples | `documents/samples/motion-deck/` on provisioned PageForge buckets; seed `gs://your-org-ops-workspace/pageforge-seed/` | demo `Showcase/` + `samples/` copied into other tenants' docs buckets (fleet `modules.yaml` comments), then excluded from RAG | **unknown** for Brightwire's own bucket. The other-spoke copy is a platform sample, not Brightwire collateral |
| Authoring templates | `client-pageforge/references/` (`landscape-deck-template.html`, `brand-kit-template.css`, `example-document.html`) | not in `services/pulse` or `modules/` | **missing** from Axle. Seed repo not readable in this pass (allowlist 403) |
| Showcase seed HTML | `gs://your-org-ops-workspace/pageforge-seed/Showcase/tenant-a-2026-outlook.html` | copied onto other spokes' docs buckets per fleet comments | **unknown** whether that seed object still exists; not Brightwire's brochure |
| Gotenberg service | Cloud Run `pageforge-pdf` in `example-project-a` (`cloudrun/pageforge-pdf.md`) | no `PAGEFORGE_PDF_URL` in the spoke chart or `schemas/pulse-config.json` | **missing** (this is a service, not tenant content) |
| PageForge feature on the new spoke | legacy `FEATURE_PAGEFORGE=true` | `spokes/example/pulse-values.yaml` `pageforge: false` (also false on the hub and the other spokes) | **missing** by fleet config. The UI route 404s while the flag is off |

### 1.4 Live checks still required

These need the legacy gcloud identity (`example-project-a`) and the Axle identity (`example-project-b`). Nothing in git can answer them.

```bash
# Legacy PageForge bucket (the one Pulse actually used). Counts and prefixes.
gcloud storage du -s gs://brightwire-pageforge-brightwire
gcloud storage ls gs://brightwire-pageforge-brightwire/
gcloud storage ls -r "gs://brightwire-pageforge-brightwire/documents/**" 
gcloud storage ls "gs://brightwire-pageforge-brightwire/brand-kits/**"
gcloud storage ls "gs://brightwire-pageforge-brightwire/pdf-cache/**"
gcloud storage ls "gs://brightwire-pageforge-brightwire/trash/**"

# What the migration actually copied, then and now.
gcloud storage ls -r "gs://brightwire-brightwire-docs/**"
gcloud storage ls -r "gs://example-project-b-brightwire-docs/documents/**"
gcloud storage ls "gs://example-project-b-brightwire-docs/brand-kits/**"
gcloud storage ls "gs://example-project-b-brightwire-docs/pdf-cache/**"

# Platform sample, separate from Brightwire collateral.
gcloud storage ls -r "gs://your-org-ops-workspace/pageforge-seed/**"

# Brochure packs on the new spoke (path from brightwire-data-import.md).
kubectl -n spoke-example exec deploy/openclaw-gateway -- \
  find /home/node/.openclaw/workspace -type f \( -name '*.html' -o -name '*.pdf' -o -name '*.motion.json' \)

# Operator export, if the VM still has it.
find ~/axle-migrate/brightwire/state/latest/tree -type f \( -name '*.html' -o -name '*.pdf' \)
```

The gateway deployment name on Axle is the spoke chart's gateway, not the legacy `openclaw-gateway` name, if those have diverged. If `exec` cannot find the deploy, use `kubectl -n spoke-example get deploy` and exec the gateway pod. Listing the backup prefix `gs://example-project-b-brightwire-backups/legacy/` shows whether a later copy of the PageForge bucket was archived under another date.

---

## 2. Improvements

### 2.1 Where the lists are

| List | What it asks for | Home |
|---|---|---|
| Browser UX plan (2026-06-15) | Drive/Finder browser. Folder-to-folder move explicitly deferred | `pulse` `docs/pageforge-browser-ux-plan.md` (blob `aeefef1b`). Implemented on pulse `c5a481d2` |
| PDF pipeline | Gotenberg export, generation cache, OIDC to Cloud Run, inline vs attachment, mobile Open PDF, preview == export PDF | pulse commits `9841897`, `e43b6c77`, `6a5cc1f3`, `657342bc`; `infra-config` `cloudrun/pageforge-pdf.md` |
| PNG OOM runbook (incident 2026-07-18) | Stream one page into the zip (`pulse` `5fdbe811`); memory floor 512Mi / 1Gi. If it recurs: page/scale cap with 413, and move raster off the request path | `gcp-admin-docs` `docs/runbooks/pulse-pageforge-png-oom.md` |
| Motion Deck | Timed player, cue sheet `pageforge.motion.v0`, continuous-scene flag | `gcp-admin-docs` `docs/pageforge/{overview,motion-deck}.md`. Legacy Brightwire flags on |
| Backlog M1 and rows 35–36 | Decide module vs feature. Motion Deck marked obsolete | `docs/plan/platform-improvement-backlog.md`  |
| Collateral PRD v0.1 | Opt-in module, print-capable renderer, `brand.json` v2, five lifecycle skills, assets bucket. P0 spike first | `docs/prd/pageforge-collateral-prd.md` (merged 2026-09-22) |
| Module PRD v0.1 | Supersedes the technical half: Typst, per-spoke renderer, assets bucket, `mcp-pageforge`, thin Pulse browser, legacy archive job. P0–P5. Cost about USD 300–500 dev and USD 10–15 per opted-in spoke per month | `docs/prd/pageforge-module-prd.md` (merged 2026-09-23). `docs/plan/pageforge-module-plan.md` is named and was not written |
| Skill triage | `client-pageforge` REWRITE into module tools; `spoke-pageforge` DROP; `marketing-pageforge-author` KEEP | `docs/plan/skill-triage-2026-09-20.md` |

Repo issue search for `pageforge` in `pulse` returned no issues. In `axle` the hits are the PRDs above (#180, #282), the backlog (#179), and later Pulse menu PRs that only mention the flag (#59, #158, #724, #739, #790). No implementation PR for `modules/pageforge` or `services/mcp/pageforge` exists. `git log --grep=pageforge` on Axle `main` is the same set, plus the incidental import of the Pulse feature inside #37 (`b1dbb3b5`, 2026-09-21) and the PDF auth file inside #946 (`2e565782`).

### 2.2 Item by item

"Done" means the behaviour is in Axle `main` today. The Brightwire spoke still has the flag off, so done items are in the image and not on the spoke menu. "Partial" means a piece of the item is in tree and a piece the source asked for is absent.

| Improvement | Source | Status | Evidence |
|---|---|---|---|
| Drive/Finder browser: folder navigation, breadcrumb drop targets, drag a document, New Folder, grid/list in `localStorage`, multi-select bulk move, Radix dialogs | `pulse` `docs/pageforge-browser-ux-plan.md`; commit `c5a481d2` (2026-06-15) | **done** | `services/pulse/components/pageforge/browser.tsx` blob `91ecfeb7` equals `pulse` `main`. Imported with the feature in an earlier change (`b1dbb3b5`) |
| Folder-to-folder move | Same plan, section "Folder-move … DEFERRED" | **not done** | Still no `moveFolder` and no `POST /api/pageforge/folders/move`. `storage.ts` moves one document |
| Gotenberg PDF export and `pdf-cache/<slug>.<generation>.pdf` | pulse `9841897`; `lib/pageforge/pdf-cache.ts`; `cloudrun/pageforge-pdf.md` | **partial** | Route and cache code are in the image (`app/api/pageforge/pdf/[...slug]/route.ts`, cache retargeted onto `lib/objects` in #980). `PAGEFORGE_PDF_URL` is absent from `schemas/pulse-config.json` and from `charts/`. The route returns 501 "PDF service not configured" when the env var is unset. No spoke sets it |
| PDF `Content-Disposition: inline`, `?download=1` forces attachment | pulse `657342bc` (2026-08-23) | **done** | `lib/pageforge/pdf-disposition.ts` blob `cd14cba2` equals `pulse` `main`. Export UI calls `?download=1` |
| Mobile / WebView preview: Open PDF instead of a blank iframe | pulse `657342bc`; `lib/pageforge/mobile-preview.ts` | **done** | blob `0642b413` equals `pulse` `main`. `app/pageforge/preview/page.tsx` blob `e7d81bd2` equals `pulse` `main` |
| Preview is the export PDF (Paged.js removed from the preview path); default zoom `page-width` | pulse `e43b6c77`, `6a5cc1f3` (2026-06-18) | **done** | Same preview page. Depends on the PDF route, so on Axle it 501s with the flag on and no PDF URL |
| PNG export streams one page into the zip (the OOM code fix) | runbook; pulse `5fdbe811` (2026-07-18) | **done** | `lib/pageforge/raster-pdf.ts` blob `847574a1` equals `pulse` `main` (`packPdfToPngExport`). PNG route calls it |
| Pulse memory floor 512Mi request / 1Gi limit | same runbook | **done** | `charts/axle-spoke/values.yaml` `pulse.resources`: requests `512Mi`, limits `1Gi` (cpu limit 500m, tighter than the legacy 1 cpu) |
| If PNG OOM recurs: cap pages/scale with HTTP 413, and raster off the request path | runbook, "If it recurs" | **not done** | Scale is rejected above 4 with HTTP 400. No page-count cap. Raster still runs inside the Next.js request (`png/[...slug]/route.ts`) |
| OIDC (or explicit no-auth) to the PDF service | `cloudrun/pageforge-pdf.md`; an earlier change | **partial** | `lib/pageforge/pdf-auth.ts` added in `2e565782` (#946): `PDF_AUTH=gcp-identity` (default, metadata ID token) or `none`. The chart never sets `PAGEFORGE_PDF_URL` or `PDF_AUTH`, so the route never gets that far on a spoke |
| Motion Deck player, `FEATURE_PAGEFORGE_MOTION`, continuous scene | `docs/pageforge/motion-deck.md`, overview, legacy ConfigMap; backlog row 36 | **not done** | `pulse` `main` has no `pf-motion-player`, no `motion.json`, no `/pageforge/motion` (code search, 0 hits). Axle has none either. Legacy Brightwire had both flags true. Backlog marks the feature obsolete. Module PRD section 6 lists motion decks and `pageforge.motion.v0` as non-goals |
| M1: module, feature, or drop | backlog M1; an earlier change | **partial** | #180 and #282 decide **module** (D1). The code is still the Pulse feature. `modules/pageforge/` does not exist. Platform PRD 14.2 still says data class "tenant docs bucket" |
| Typst renderer, template families, golden renders, `checks.json`, embedded fonts, bleed, PPTX, social sizes | module PRD sections 3 and 7 (supersedes the collateral PRD's Chromium+Paged.js engine) | **not done** | No module package, no `templates/`, no `fonts/`, no `services/mcp/pageforge`. Upload still rejects non-HTML (`upload/route.ts`, 5 MB). `inline.ts` still strips Paged.js |
| Tenant assets bucket `<prefix>-<slug>-assets` | module PRD D3; collateral PRD O1 | **not done** | `terraform/gcp/modules/storage/variables.tf` `tenant_purposes` default: `docs`, `datasets`, `dashboards`, `filemanager`, `backups`, `audit`. No `assets` purpose. Runbook `docs/runbooks/pulse-tenant-content.md` still says PageForge documents live at `gs://<project>-<slug>-docs/documents/` |
| `mcp-pageforge` and the five `collateral-*` skills | both PRDs; triage REWRITE | **not done** | No `services/mcp/pageforge`. `agent-packs` `departments/marketing/skills/` is still the ten craft skills (`marketing-pageforge-author`, art direction, wireframe, design QA, adversarial critique, diagram SVG, team collaboration, golden-reference-pack, brand-extraction, product-marketing-foundation). Search for `collateral-brief` in `agent-packs`: 0 hits. `marketing-pageforge-author/SKILL.md` (blob `d34df541`) still says "Build branded PageForge HTML" and "Mechanics: PageForge tools (mcp-pageforge)" |
| Thin read-only Pulse browser; delete upload, rename, move, folders, documents, brand-kits, pdf, png | module PRD 3.8 and section 5 | **not done** | All of those routes are still under `services/pulse/app/api/pageforge/` |
| One-time archive of legacy HTML into `legacy/` on the assets bucket | module PRD section 5 step 1 | **not done** | No archive job. The migration rsync did not target the PageForge bucket (section 1.2) |
| `brand.json` v2 (fonts, type scale, chart and diagram themes, machine rules) | both PRDs section 3.4 | **not done** | No `schemas/brand-kit.v2.json`. Brightwire `brand/brand.json` is the nine-colour v1 file (section 1.2) |
| Fix contradictory skill text (owner vs `pack.yaml`, phantom `marketing-design-qa-pageforge`) | collateral PRD section 2.3 cause 9 and recommendation 9 | **not done** | `SKILL.md` `metadata.owner: sophia-marketing`; `departments/marketing/pack.yaml` `owner: diana-designer` (pack commit `75efd03`). The skill still names `marketing-design-qa-pageforge`. The skills directory has `marketing-design-qa` only |
| `client-pageforge` rewritten into module tools; `spoke-pageforge` dropped | `docs/plan/skill-triage-2026-09-20.md` lines 125 and 240 | **partial** | `spoke-pageforge` is absent from `agent-packs` (the DROP). `client-pageforge` is also absent, and nothing replaced it: no MCP tools, and the KEEP skill still points at `mcp-pageforge`. `openclaw-seed` `skills/hub/spoke-pageforge` and `skills/shared/marketing-pageforge-author` were not readable here (allowlist 403) |
| P0 spike: Brightwire brochure v3 as a spec, side by side with legacy `brochure-v6.pdf` | module PRD section 7.1; collateral PRD section 6.1 | **not done** | No `docs/plan/pageforge-module-plan.md`. No golden brochure in the repo. Open questions O1–O8 in the module PRD are unanswered in code |
| PageForge enabled on the Brightwire spoke | legacy flag true; fleet values | **not done** | `featureFlags.pageforge: false` on `spokes/example/pulse-values.yaml` and on every other spoke and the hub. With the flag off, `/pageforge` 404s (`docs/status/2026-09-20-hub-bootstrap.md` records that for canary) |

**Count: 6 done, 4 partial, 12 not done (22 items).**

The 6 done items are the June–August 2026 Pulse fixes. They entered Axle as a copy of `pulse` `611b7db` inside the modules framework PR (#37), not as a port that re-decided them. Later Axle commits touched the storage client (#980, object storage for Azure) and PDF auth (#946). They did not add templates, Typst, or a tool server.

The 12 not-done items are the list in the two PRDs plus the deferred folder move, the OOM follow-ups, and Motion Deck. Motion Deck is the one item later documents say to leave behind.

---

## 3. Feature-parity gaps beyond that list

These are in the legacy product description or the current Axle code and are not separate rows above.

- **Agents have no working authoring path.** Legacy agents used `pf-gcs.mjs` with Workload Identity because `/api/pageforge/*` is SSO-only (`gcp-admin-docs` `docs/pageforge/authoring.md`). Axle has no `pf-gcs` in the gateway image and no `mcp-pageforge`. The pack skill tells the author to use the MCP server anyway.
- **Upload is HTML only**, 5 MB, with the message that DOCX/PDF conversion is not available (`app/api/pageforge/upload/route.ts`). That limit is unchanged from legacy.
- **Print model is still the browser.** `inline.ts` still strips Paged.js and sends HTML to Chromium. The collateral PRD's causes 1–3 (running headers dead, fonts never embedded, no bleed, overflow rescale, `background-image` not inlined) are still true of this code. The module PRD's Typst decision is the proposed replacement and is not built.
- **No chart, diagram, PPTX, or social-size pipeline** in the Pulse feature. Diagrams remain hand-written SVG via `marketing-diagram-svg` in the pack.
- **Collateral and the docs site share `documents/`.** `docs/runbooks/pulse-tenant-content.md` and the docs module both use `pulse.config.docsBucket`. The module PRD calls this out: a collateral HTML file under `documents/` is eligible for the Docusaurus build and the RAG indexer. That split has not been made. `your-org-content` `documents/wireframes/*.md` already sits on that prefix.
- **Menu hiding is newer than the legacy app.** An earlier platform change drops disabled surfaces from the menu. With `pageforge: false`, Brightwire users do not see a disabled PageForge item. Legacy Pulse showed the module because the flag was on.
- **CPU limit is 500m** on the Axle Pulse chart (`values.yaml`), against the legacy OOM runbook's 1 CPU / 1Gi. Memory matches the runbook. A multipage PNG at scale 2 would contend with a lower CPU cap if the flag were turned on.
- **`FEATURE_PAGEFORGE_SCENE`** is set on the legacy Brightwire ConfigMap and has no Axle equivalent. The module PRD parks continuous-scene work with Motion Deck.

---

## 4. Recommended next steps

Ordered. Cost and platform trade-offs are marked.

1. **List the legacy bucket before anyone copies it.** Run the section 1.4 commands for `gs://brightwire-pageforge-brightwire` and for the brochure files on the spoke PVC and under `~/axle-migrate/brightwire/state/latest`. This is operator time only. The git record cannot answer "did all the content get migrated?" until those counts exist. Record object counts, prefix totals, and whether `documents/`, `brand-kits/`, `pdf-cache/`, and `trash/` are present.

2. **Keep any copy out of `gs://example-project-b-brightwire-docs/documents/`.** That prefix is the private docs site and the RAG corpus (`docs/runbooks/pulse-tenant-content.md`, module PRD cause 10). A rsync of the PageForge bucket into it would publish draft brochures as documentation. Park a preservation copy at `gs://example-project-b-brightwire-backups/legacy/pageforge/` (backups bucket already exists for this tenant) or under a future assets-bucket `legacy/` prefix. Storage cost is the size of the listing in step 1; the trade-off is publishing drafts, not the storage bill.

3. **Leave `featureFlags.pageforge` false.** Turning it on against the current docs bucket shows an empty browser (section 1.3) and Export PDF/PNG returns 501. Wiring a new Gotenberg (`pageforge-pdf` shape: 1 GiB, scale to zero, max 3) restores the legacy print bugs the PRDs exist to remove, and it needs `run.invoker` plus a chart key that does not exist yet. Confirm whether the old Cloud Run service is still up (`gcloud run services describe pageforge-pdf --region=us-central1 --project=example-project-a`) so it is not left billing in the legacy project.

4. **Decide the engine on the P0 spike, and do not start the module build first.** Module PRD O1/D2 is Typst for every PDF and raster, reversible after one brochure compared with legacy `brochure-v6.pdf`. Collateral PRD O3 still had Chromium+Paged.js as the default. Those are different images, different monthly cost (module PRD: about USD 10–15 per opted-in spoke; collateral PRD: USD 30–45 because Chromium wants 1 vCPU / 2 GiB), and different dev spend (module PRD about USD 300–500 over 25–30 runner cards; collateral PRD about USD 900). The spike is the cheap way to pick. `docs/plan/pageforge-module-plan.md` is supposed to be written after that comparison. Casey's open questions O1–O8 in the module PRD are still open; O2 (new assets bucket vs a docs prefix) and O7 (renderer per spoke vs one hub renderer) are the ones with a real platform and cost split. A per-spoke renderer isolates tenant fonts and drafts and costs a replica on every opted-in spoke. A hub renderer is cheaper and crosses the tenant boundary the PRD rejects (M3).

5. **Treat "open the old brochures" as an archive, separate from the module.** If the listing in step 1 shows a corpus people still need to download, a read-only copy plus a download link is enough. It does not require Typst, Gotenberg, or the flag. Building the Pulse write routes up so agents can keep hand-writing HTML recreates the 6,587-line skill the PRDs say to retire.

6. **Stop pointing the marketing skill at a tool server that is not there.** `marketing-pageforge-author` on `agent-packs` `75efd03` tells the author to use `mcp-pageforge` and to emit HTML. Until P2 of the module PRD, that skill cannot succeed. A pack edit that says the tool surface is not installed is small. Replacing it with `collateral-brief/draft/design/critique/publish` is the PRD's team half (`docs/prd/collateral-team-prd.md` was named and not written) and should wait on the tool surface. Also still open, and cheap relative to the renderer: the owner mismatch (`sophia-marketing` in the skill front matter, `diana-designer` in `pack.yaml`) and the reference to `marketing-design-qa-pageforge`, which is not a skill in the pack.

7. **Do not port Motion Deck or continuous scene.** Backlog row 36 marks them obsolete. The module PRD section 6 and the collateral PRD non-goals drop them until a static pipeline is customer-ready. The legacy flags were on for Brightwire; the player code was not in `pulse` `611b7db`, which is the tree Axle copied.

---

## Sources

- Axle: `docs/prd/pageforge-module-prd.md` (#282), `docs/prd/pageforge-collateral-prd.md` (#180), `docs/plan/platform-improvement-backlog.md` (#179), `docs/plan/skill-triage-2026-09-20.md`, `docs/prd/axle-platform-prd.md` (14.2 data-class row, 22.1), `docs/runbooks/pulse-tenant-content.md`, `services/pulse/app/api/pageforge/**`, `services/pulse/lib/pageforge/**`, `services/pulse/components/pageforge/**`, `charts/axle-spoke/values.yaml` `pulse.resources`, `terraform/gcp/modules/storage/variables.tf`, `tools/migrate/inventory.sh`, `tools/migrate/export-modules.sh`. Import commit `b1dbb3b5` (#37). PDF auth `2e565782` (#946). Object client `449abd71` (#980).
- `brightwire-ai/pulse` `611b7db`: `docs/pageforge-browser-ux-plan.md`; commits `c5a481d2`, `9841897`, `e43b6c77`, `6a5cc1f3`, `aec0df02`, `5fdbe811`, `657342bc`.
- `your-org/gcp-admin-docs`: `docs/pageforge/overview.md`, `docs/pageforge/authoring.md`, `docs/pageforge/motion-deck.md`, `docs/runbooks/pulse-pageforge-png-oom.md`.
- `your-org/infra-config`: `cloudrun/pageforge-pdf.md`, `scripts/spoke/pageforge-spoke.sh`, `hub/scripts/pageforge-hub.sh`, `k8s/brightwire/pulse-configmap.yaml`, `k8s/spoke-gitops/pulse/overlays/brightwire/pulse-spoke-config-overlay.yaml`.
- `your-org/fleet-repo` `b710238`: `docs/migration/inventory-brightwire.md`, `docs/migration/brightwire-data-import.md`, `spokes/example/pulse-values.yaml`, `spokes/example/modules.yaml`, and the `samples/` notes on the other spokes' `modules.yaml`.
- `your-org/content-repo`: `brand/brand.json`, `brand/logo-horizontal-purple.png`, `documents/wireframes/2026-10-22-website-tranche-b-operating-ledger-wireframe-lock.md`, `wiki/marketing.md`.
- `your-org/packs-repo` `75efd03`: `departments/marketing/pack.yaml`, `departments/marketing/skills/marketing-pageforge-author/SKILL.md`.
- `brightwire-ai/pulse-docs-brightwire`: `docs/marketing/marketing-workflow.md`, `docs/marketing/golden-clone-gym.md` (process notes, not the binary packs).
- Unread in this pass (not on the repo allowlist): `your-org/gcp-admin-portal`, `your-org/openclaw-seed`.
