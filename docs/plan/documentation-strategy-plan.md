# Documentation strategy: implementation plan

| Field | Value |
|---|---|
| Status | draft v0.2 (aligned to PRD v0.3 after merge an earlier change); plan-mode review next; no plan_lock_at until approve |
| Author | Carlos (`main`) via coding runner; P0 evidence from hub seat |
| Reviewer(s) | Gabriela (`governance`, plan mode); human marks ready / merges (or docs/plan auto-merge after an earlier fleet change) |
| PRD | `docs/prd/documentation-strategy-prd.md` **v0.3** (an earlier change merged 2026-09-24) |
| Date | 2026-09-25 |
| Cost estimate | dev: ~USD 200-450 (20-26 cards) + 5-7 human h · run: no new service (PRD §9 v0.3) |
| Board | https://boards.axle.example.com/boards/9000000000000001027 |

## 1. Summary

Restore private Docs sites (homepage ownership + fail-loud builds), make wikis searchable and fresh, run spoke wiki upkeep on every spoke, distribute the product wiki to every tenant store, move public docs to the Website module at `/docs` under the tenant domain (docs collection on the **existing site kit**; Starlight optional), turn off ungated `docs-public`, and clean up. **Docusaurus stays** for the internal Docs module (PRD v0.3 D2/F17). There is **no** builder-convergence card.

Casey locked product decisions 2026-09-24; v0.3 withdrew convergence after follow-up questions. Gabriela **prd-mode APPROVE** on #297 (2026-09-24); GitHub comment may still need paste if `reviews:write` was 403.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Docs builder | Docusaurus 3.10.1; placeholder `index.md` only when **zero** Markdown; no output `index.html` check; source hash omits builder image identity | `modules/docs/image/build.js`, `package.json` |
| Config | `markdown: { mermaid: true }` only (default MDX for `.md`) | `modules/docs/image/site/docusaurus.config.js` |
| Sync guard | Refuses tree without `index.html`; fresh pod init fails | `modules/docs/sync/sync.sh` |
| Live effect | Three spokes still serve stale placeholder since 2026-09-22 (Tenant F, Tenant C, Tenant D); Brightwire temp root may unblock private | PRD §2; hand-off 2026-09-25 |
| Site builder | Astro 7.3.3 kit; MDX/RSS/sitemap; no docs collection layout yet | `services/site-builder/kit/package.json` |
| Product wiki | axle-docs #10 open (validate blocked on banned CLI token — fix in flight); #9 duplicate close-without-merge | axle-docs pulls |
| Spoke wiki upkeep | Brightwire only until six pack bumps (H01 / OP08) | PRD Q6; spoke-wiki runbook §8 |

## 3. P0 preliminary research

### 3.1 Questions

| # | Question | Answer | Status |
|---|---|---|---|
| Q2 | CommonMark `format: 'detect'` on 3.10.1? | **Yes.** Config target: `markdown: { mermaid: true, format: 'detect' }`. Experimental caveat; P1 fixtures required. | answered |
| Q3 | Site kit docs collection (sidebar, prev/next) offline in site-builder? | **Conditional yes** — content collection + layout in kit (Starlight optional). Image vendors deps at build. Offline smoke on first P3 card. | answered (desk); smoke open |
| Q4 | Static search on Docs (local-search) and site kit (Pagefind or equiv) behind oauth2-proxy? | **Conditional yes** — same-origin static assets; keep under auth gate. | answered (desk); live prove open |
| Q7 | 09-24 wiki upkeep? | Product wiki: **no** PR 09-24; 09-25 #10 blocked on validate. | answered |
| Q5/Q6/Q8 | Fan-out; six packs; legacy readers | Human / OP08 | blocked-human |

### 3.2 Findings that change the plan (v0.2)

- **No C14 / F17 convergence work.** PRD v0.3 closed it.
- **P3 is site-kit docs layout**, not "migrate private Docs to Starlight".
- **H01–H03 + docs-builder image build/pin** are **OP08 `infra-issue path: operator`** (IT operator plan an earlier change). Stay Human Review for Casey until OP06/OP07 operator queue; then move there. Do not build a separate path.
- **C07 = spoke pack bumps + spoke declared cron only.** Hub product-wiki cron is **gateway-templates** F1/D8 (hub-wiki-upkeep → engineering, pack-declared). Today hub cron is hand-created: **templates rebuild must declare it first** or product wiki upkeep stops when hand crons are removed.
- **Runner path:** C01 needs `modules/docs/**` on hub axle runner policy (fleet widen PR).

### 3.3 Exit

`plan_ok` for P1–P2 now. P3 after Q3/Q4 coding smoke. Plan-mode review on this document next.

## 4. Target design

```mermaid
flowchart LR
  subgraph private [Private Docs module — Docusaurus stays]
    Wiki[wiki + product-wiki documents]
    DocsBuilder[docs-builder]
    PrivateNginx[nginx + oauth2-proxy]
    Wiki --> DocsBuilder --> PrivateNginx
  end
  subgraph public [Website module — site kit]
    SiteDocs[site/docs collection]
    SiteBuilder[site-builder docs layout]
    ProdNginx[nginx prod /docs]
    SiteDocs --> SiteBuilder --> ProdNginx
  end
  ProdWiki[axle-docs product wiki] -->|F10 fan-out| Wiki
  ProdWiki -->|F14| SiteDocs
```

- **P1:** F1–F5 + F15 off (fleet `public.enabled: false`).
- **P2:** F6–F12 (search, freshness, neutral FM, fan-out, spoke packs, template).
- **P3:** F13–F14 public docs collection on Website module.
- **P4 cleanup:** F15 remove `docs-public` from module; F16 archive legacy repos. **No convergence spike.**

Topology: owner+reviewer (Carlos / Gabriela). Human edges: H01–H03 and image pins via OP08.

## 5. Work breakdown

| # | Unit | Owner | Depends | Definition of done | Est. USD |
|---|---|---|---|---|---|
| C01 | P1 hotfix F1–F5 in `modules/docs` | runner | path policy `modules/docs/**` | Tests: landing, fail-no-index, detect fixtures; axle PR | 40-80 |
| C01b | Fleet pin docs-builder + `public.enabled: false` ×3 | runner + **OP08/Casey** | C01 image digest | No public placeholder 200; rebuilds | 15-25 + human |
| C01c | F4 telemetry on sync refuse / init fail | runner | C01 | Induced canary refuse in telemetry ≤15m | 15-25 |
| C02 | F6 Docs local-search plugin | runner | C01 | Phrase search on private site | 25-40 |
| C03 | F7 freshness badges | runner | C01 | `changed` visible; stale >30d | 20-35 |
| C04 | F8 neutral front matter + validators | runner | C01 | Both wikis validate | 25-40 |
| C05 | F9 exclude README/`_category_` from publish | runner | — | RAG clean | 10-20 |
| C06 | F10 product wiki fan-out code + TF PR | runner | H02 apply | RAG any spoke returns product-wiki | 40-60 |
| C07 | F11 **spoke** pack bumps path + **spoke** declared cron | Diego/runner + H01 | plan lock; **not** hub cron | Runner record/day × spokes ×5 days | human+20 |
| C07h | Hub product-wiki cron declared in pack/chart | gateway-templates plan | templates F1/D8 | Cron not hand-only; upkeep survives rebuild | templates board |
| C08 | F12a–c template + skills first-source wiki | runner | C04 | G7 on canary from RAG | 30-50 |
| C09 | F12 weekly audit turn | persona skill | C08 | Comment on standing wiki card | 15-25 |
| C10 | Site-kit docs collection layout (+ optional Starlight) offline smoke | runner | Q3 | Offline `/docs` sample build | 40-80 |
| C11 | F13 Tenant A dev prove | runner | C10 | Dev `/docs` + search under gate | 40-60 |
| C12 | F14 Brightwire public docs path | runner | C11, H03 | Prod 200 after human site-publish | 30-50 |
| C13 | F15 remove `docs-public` from module | runner | C12 | Chart values gone | 15-25 |
| C15 | F16 archive legacy docs repos after Q8 | human+runner | Q8 | Archived; wiki page updated | 10 |
| H01 | Six spoke pack bumps / builds / pins | Casey **OP08** | C07 ready | Pins live | human |
| H02 | Terraform fan-out grants | Casey **OP08** | C06 PR | Apply recorded | human |
| H03 | site-publish Tenant A then Brightwire | Casey **OP08** | C11/C12 | Audit human approve | human |
| P4-lock | Gabriela plan-mode + `plan_lock_at` | governance | this PR approve | EPIC locked | 15 |

**Removed vs plan v0.1:** C14 convergence spike (PRD F17 closed).

Board: EPIC, P1–P4, H01–H03, C01. Cut remaining cards after plan-mode APPROVE.

## 6. Verification and acceptance

From PRD G1–G7 (G6 = public docs share site brand; G6 no longer means one builder):

1. Every enabled Docs Deployment ready; successful builds have root `index.html`.
2. Search + freshness on private Docs.
3. Wiki-upkeep per spoke per day ×5; hub upkeep only if declared cron exists.
4. Product wiki in every tenant RAG; Brightwire `/docs` after human publish.
5. No ungated public Docs hostname.
6. Public docs collection matches site chrome.
7. Canary newcomer five questions from spoke wiki via RAG.

## 7. Cost estimate

| Kind | Estimate | Cap |
|---|---|---|
| Development | USD 200-450 + 5-7 human h (20-26 cards) | 1.5× |
| Run | ~0 new; Docusaurus builder remains | — |

## 8. Risks, rollback, open questions

| Risk | Mitigation |
|---|---|
| CommonMark experimental | P1 fixtures; keep `.mdx` for components |
| Static search + oauth2-proxy | Same gate; prove before prod |
| Fan-out grant blast | Prefix `product-wiki/` only; OP08 apply |
| Hub cron removed before templates declare | **C07h before** decommissioning hand crons |
| OP08 queue not built | H* stay Human Review; no parallel path |
| Runner path lag after fleet widen | Wait control-api policy lag before C01 ops |

Rollback: revert fleet image pin; previous builder rebuilds (F3).

## 9. Sources

- brightwire-ai/axle#297 — PRD v0.3 merged
- brightwire-ai/axle:docs/prd/documentation-strategy-prd.md @main
- brightwire-ai/axle#298 — this plan
- brightwire-ai/axle#318 — IT operator / OP08
- brightwire-ai/axle#315 — gateway templates (hub cron)
- modules/docs/image/**, services/site-builder/**
- Board https://boards.axle.example.com/boards/9000000000000001027

## Implementation status

- 2026-09-24 — plan v0.1 after P0 desk spikes; board opened; Gabriela prd APPROVE
- 2026-09-25 — plan v0.2 aligned to PRD v0.3 (no convergence); H* OP08; C07 spoke-only; unstall C01 path widen + wiki #10 CLI fix
