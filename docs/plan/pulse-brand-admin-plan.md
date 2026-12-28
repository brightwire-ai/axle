# Pulse brand admin: implementation plan

| Field | Value |
|---|---|
| Status | draft (P0 research) |
| Author | Carlos — Chief of Staff (main) |
| Reviewer(s) | reviewer (routine docs/**); the human who marks the PR ready |
| PRD | none: display-only admin section. Writer contract is docs/plan/brand-profile-migration.md. |
| Date | 2026-10-30 |
| Cost estimate | dev: USD 16 LLM + 2 human hours · run: USD 0/month (section 7) |

## 1. Summary

Spoke Pulse Admin gains a read-only Brand tab for a pulse-admin. It shows the published console kit (colors, font names, logos) and, when the tenant has published it, the BRAND.md contract agents use for documents. It does not edit, lock, upload, or theme the public site. Hub Admin is unchanged. Assumptions: read-only; pulse-admin only; v1 reads the published kit, not the live workspace file.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Admin | Spoke /admin is AdminPanel (Status, Documents, Requests, Audit, Integrations, Actions). Hub mode never mounts it. Signed-in users can open it; change requests need isAdmin. | brightwire-ai/axle:services/pulse/app/admin/page.tsx, brightwire-ai/axle:services/pulse/app/admin/admin-panel.tsx |
| Console kit | Content repo brand/ publishes on merge. Pulse reads brand.json and a fixed logo list from the dashboards bucket, caches five minutes, maps colors to CSS variables, and falls back to product defaults. fonts is allowed and not rendered. First existing logo wins. Cap 512 KiB. | your-org/axle-docs:wiki/pulse.md, brightwire-ai/axle:docs/runbooks/pulse-tenant-content.md, brightwire-ai/axle:services/pulse/lib/brand/types.ts, brightwire-ai/axle:services/pulse/lib/brand/load-brand.ts, brightwire-ai/axle:services/pulse/lib/brand/remote.ts |
| Agent contract | Workspace BRAND.md is the canonical profile. Other agents, including website specialists, call brand_profile_get. One axle-brand-v1 block (DRAFT or LOCKED, colors, heading and body fonts, logo checksum) plus prose. LOCKED styles documents; DRAFT does not. The skill says Pulse brand.json is a separate consumer. | your-org/packs-repo:spoke-base/skills/brand-profile/SKILL.md, your-org/packs-repo:spoke-base/skills/brand-profile/references/BRAND.template.md, brightwire-ai/axle:services/control-api/src/specialists.js, brightwire-ai/axle:docs/plan/brand-profile-migration.md |
| Not the same file | Surveyed content kits publish brand.json and logos, not BRAND.md. Pack seeds still carry a long prose contract. Source reads allow site/** by default, not brand/, and refuse non-text. No HTTP brand_profile_get. | your-org/content-repo:brand/README.md, your-org/content-repo:brand/README.md, brightwire-ai/axle:services/control-api/src/source.js |
| Website | The public site is built from the content repo. The design system is platform-owned. The website tool grant includes brand_profile_get and does not inject it into the build. | your-org/axle-docs:wiki/website.md |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Answer | Status |
|---|---|---|---|
| Q1 | Hub or spoke Admin? | Spoke only. Hub mode does not mount AdminPanel. | answered |
| Q2 | What can the page read without a new spoke power? | The dashboards brand/ prefix Pulse already reads. | answered |
| Q3 | Is BRAND.md already published there? | No in the kits surveyed. Empty state, not product defaults labeled as the firm brand. | answered |
| Q4 | Who sees claims? | Assumed pulse-admin only. | answered (assumption) |
| Q5 | May the tab write? | No. | answered (assumption) |

### 3.2 What was read

The current-state sources, plus brightwire-ai/axle:docs/templates/plan-template.md, brightwire-ai/axle:services/pulse/README.md, your-org/packs-repo:tenants/example/defaults/personas/main/BRAND.md (prose contract shape only; no tenant claims copied), brightwire-ai/axle#1190 (spend basis), and brightwire-ai/axle#1117 (unrelated open Pulse PRD).

### 3.3 Findings that change the plan

Section 4 is two panels, because the shell loader and brand_profile_get are different consumers. Section 4 does not add a workspace read. Section 5 does not publish each tenant's BRAND.md. Section 4 does not restyle the public site.

### 3.4 Exit

plan_ok. The screen can use the bucket prefix Pulse already mounts.

## 4. Target design

A Brand tab on spoke AdminPanel, rendered only when isAdmin is true. Others see one line: pulse-admin only. Hub Admin is not modified.

Panel A, console kit: the existing bucket read, extended to list every fixed logo that exists (brand-icon.svg, brand-icon.png, logo-light.svg, logo-dark.svg, and the brand.json logo when it is one of those or an https URL the loader already accepts). Swatches for the mapped CSS variables, with contrast notes. Font names from brand.json.fonts when present, with a generic fallback specimen and no new font host. A missing kit says the console is on product defaults and that those defaults are not this tenant's brand. Do not put the product mark in the gallery as if it were the tenant logo.

Panel B, published contract: if brand/BRAND.md is in the same prefix, render sanitized markdown (no raw HTML, no remote images, cap 256 KiB). If one axle-brand-v1 block is present, also show status, revision, four swatches, heading and body fonts, and whether logo, footer, and approval are present. Do not invent a block. Do not fetch paths written in the prose. If the object is absent, say the contract is not published here and that agents still read the workspace file. This tab does not show that live file.

Legend, always: console colors come from published brand.json; documents take a LOCKED profile, otherwise standard styles; the public site is not themed by this tab.

No write, sync, lock, or upload control. Publishing the contract remains a content-repo pull request under brand/. Pulse uses its existing cache interval.

Out of scope: editing the profile, generating brand.json from a LOCKED block, site tokens, a hub brand browser, font hosting, and any cross-tenant read.

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| 1 | Bucket reader returns the shell kit, every fixed logo that exists, and BRAND.md when present. Caps: logo 512 KiB, markdown 256 KiB. Missing kit is an explicit empty result. Tests: present, missing, markdown present, markdown absent, oversize logo skipped. No caller-supplied path. | coding runner, brightwire-ai/axle, services/pulse/lib/brand/** | none | Those tests pass. | none: library only; no spoke-visible change until unit 2. | USD 6 LLM |
| 2 | Admin Brand tab, admin-only, two panels and the legend. Hub page untouched. Fixture tests use no real tenant palette or logo. | coding runner, services/pulse/app/admin/** | unit 1 | Brand tab gated on isAdmin. Hub page has no Brand tab. Tests pass. | human: a pulse-admin of one spoke — open that spoke's Pulse, Admin, Brand. Expect the console panel, the contract panel or its empty state, and the legend. A non-admin sees only the pulse-admin line. Product defaults are not captioned as the firm's brand. | USD 8 LLM |
| 3 | One wiki sentence after the image ships: Admin has a read-only Brand tab; editing stays a content-repo pull request. | wiki upkeep, docs repo | unit 2 shipped | your-org/axle-docs:wiki/pulse.md states the tab and the read-only limit. | none: docs only; the spoke check is unit 2. | USD 2 LLM |

## 6. Verification and acceptance

Pulse unit tests from units 1 and 2. A pulse-admin sees both panels and the legend. A non-admin does not see swatches or contract text. Hub /admin has no Brand tab. The page has no write control. A tenant without brand/BRAND.md sees the empty contract state. A missing kit does not present the product palette as the tenant brand.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | USD 16 runner LLM and 2 human hours | Guess, scaled from brightwire-ai/axle#1190, whose runner report recorded USD 1.95 for a smaller Pulse UI change. | 1.5 x (USD 24 LLM, 3 human hours) |
| Run cost | USD 0 / month | Same Pulse process and bucket prefix. No new font host or meter. | USD 0 |
| Cost avoided | none | Display only. | |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| The tab is read as the live agent profile. | medium / medium | Legend and empty state say the workspace file is not loaded. Rollback: remove the tab. |
| Markdown fetches a remote image or runs HTML. | low / medium | Sanitize. Admin-only. Size cap. |
| Product defaults are shown as the firm brand. | medium / high | Empty kit is a sentence, not a default gallery. |
| A later change accepts a caller path. | low / high | Fixed object names only. |

Rollback reverts the Pulse change. This plan writes no tenant object. Existing documents are not restyled.

Open questions for a human: should every signed-in user see the swatches, or only pulse-admins? After this screen, should a later change copy a LOCKED profile into brand.json and the site tokens? That later change is not in this plan.

## 9. Sources

- brightwire-ai/axle:docs/templates/plan-template.md
- brightwire-ai/axle:services/pulse/app/admin/page.tsx
- brightwire-ai/axle:services/pulse/app/admin/admin-panel.tsx
- brightwire-ai/axle:services/pulse/lib/brand/types.ts
- brightwire-ai/axle:services/pulse/lib/brand/load-brand.ts
- brightwire-ai/axle:services/pulse/lib/brand/remote.ts
- brightwire-ai/axle:services/control-api/src/source.js
- brightwire-ai/axle:services/control-api/src/specialists.js
- brightwire-ai/axle:docs/runbooks/pulse-tenant-content.md
- brightwire-ai/axle:docs/plan/brand-profile-migration.md
- your-org/axle-docs:wiki/pulse.md
- your-org/axle-docs:wiki/website.md
- your-org/packs-repo:spoke-base/skills/brand-profile/SKILL.md
- your-org/packs-repo:spoke-base/skills/brand-profile/references/BRAND.template.md
- your-org/packs-repo:tenants/example/defaults/personas/main/BRAND.md
- your-org/content-repo:brand/README.md
- your-org/content-repo:brand/README.md
- brightwire-ai/axle#1190
- brightwire-ai/axle#1117

## Implementation status

- 2026-10-30 — plan drafted (P0 research), draft pull request opened with this file.
