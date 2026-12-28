# Pulse Microsoft Teams package plan: build the Teams app zip from git, download it from Pulse admin

| Field | Value |
|---|---|
| Status | v0.2, implemented 2026-09-30 (TP01-TP05; TP-D1..TP-D6 taken as the proposed defaults on Casey's "proceed with implementation"). Live: control-api dev-e3816ec, axle-hub 0.0.0-dev.20260930182407, Pulse dev-8c612e2 on tenant-a-energy and tenant-d. Open: pulse-admins members (Casey), tenant-a-energy / tenant-c catalog app ids, TP07 |
| Date | 2026-09-30 |
| Author | Claude Code admin seat (this Mac) for Casey |
| Executor | this seat, end to end, after Casey accepts the decisions |
| Brief | Casey 2026-09-30, after a stale local zip (1.0.2) was uploaded over the live 1.0.3 for Tenant D: "instead of building these zip files locally we should come up with a better process, maybe with the pull request or with the repo"; then "perhaps we can build a Teams section in the Pulse admin page for downloading this zip file. Proceed with planning" |
| Parent | `docs/prd/pulse-integrations-page.md` v0.1 (F1 Integrations tab, F6 Teams bot tile; this plan amends X3, see 5); `docs/plan/msteams-bots-plan.md` 2 step 5; `docs/runbooks/spoke-teams-and-website.md` "App Package"; `docs/templates/teams-app/` |
| Cost estimate | dev: **estimate 120 USD, cap 200 USD** (7 build cards at the measured 5-25 USD per card, section 6); run: none. One Control API call and one Pulse render per download |

## 0. Summary

**The problem.** Each spoke's Teams app package is hand-built: someone copies the template, edits `manifest.json`, zips it on a laptop and sends the file to whoever uploads it in the Teams admin center. On 2026-09-30 this went wrong for Tenant D. The Mac held four zips for the same app id (1.0.1, 1.0.2, 1.0.3, 1.0.4) with nothing saying which was live. A diagnosis made from the stale 1.0.1 was wrong, and 1.0.2 was uploaded over 1.0.3, a downgrade. There is no review, no version rule, and no record of what any customer has installed.

**The fix.**

1. **One source of truth in git.** A small per-spoke file, `spokes/<slug>/teams-app.yaml` in fleet, holds only what differs between tenants: `version`, name, descriptions and accent colour. Everything else (the manifest shape, `supportsChannelFeatures: tier1`, RSC permissions, icons) comes from one template in axle. A change is a fleet PR with a visible diff.
2. **CI guards.** Fleet CI rejects a PR that doesn't raise `version` when the file changes (no downgrades), and one that breaks the name and description length limits. Axle CI renders every combination against the vendored Microsoft v1.25 schema.
3. **Built on demand, never stored.** A Control API route builds the package on request. It uses the template baked into the image, the fleet file read through the GitHub App (pinned to a commit sha) and the bot app id from `tenant--<slug>--TENANT_MSTEAMS_APP_ID`, which the Control API can already read. It validates the result and returns the zip with its version and source sha. Nothing is published to a bucket, so there is no stale copy to pick up.
4. **Pulse admin, Integrations → Microsoft Teams.** This is the first tile of the Integrations tab (PRD F1/F6). It shows whether Teams is configured, the package version and the git commit it comes from, and a Download button. It also has the three install steps, including adding the app in each private channel. The download is audited.
5. **Upload stays manual.** Microsoft publishes to an org catalog only through a signed-in admin, so the customer's admin (or Casey) uploads the zip. The page says exactly what to do and what version they should see afterwards.

**Out of scope.** Publishing to the Teams catalog by API. Reading the installed catalog version back (a phase 2 option, TP-D6, which needs a Graph permission grant). The rest of the Integrations PRD (credential connect, D1-D8 there). Private-channel delivery for EC is the intake `docs/plan/tenant-d-teams-app-install-intake.md`.

## 1. Current state (verified 2026-09-30 on origin/main)

| Area | Fact | Source |
|---|---|---|
| Template | `docs/templates/teams-app/{manifest.json,color.png,outline.png,README.md}`, manifest 1.25 with `supportsChannelFeatures: tier1` and 9 RSC permissions; `BOT_APP_ID` placeholder | an earlier change |
| Build | no script; runbook says substitute, zip three files at the root, upload | `docs/runbooks/spoke-teams-and-website.md` |
| Bot app id | Secret Manager `tenant--<slug>--TENANT_MSTEAMS_APP_ID`, not a fleet value; the Control API may read `TENANT_MSTEAMS_{APP_ID,APP_PASSWORD,TENANT_ID}` | `services/control-api/src/gcp.js:10`, `sitepublish.js:227` |
| Teams spokes | `channels.msteams.enabled: true` on tenant-a-energy, tenant-c, tenant-d | fleet `spokes/*/values.yaml` |
| Fleet CI | one `ci.yml`, no GCP credentials; layering allows only yaml/json/md (so no icons) and `ci/*.py` code | fleet `.github/workflows/ci.yml` |
| Control API | routes in `src/app.js` `buildRouter`; tenant token passes `requireTenantOrScope` for its own slug; `gcp.getObject` is JSON/text only; audit `src/audit.js` `append` | `services/control-api/src/*` |
| Pulse | Next.js; admin tabs in `app/admin/admin-panel.tsx`; BFF routes under `app/api/admin/*` with `requireRole`; feature flags `FEATURE_*` from `pulse.config.featureFlags`; `ControlApiClient.call()` parses JSON only; attachment responses already exist (PageForge PNG zip) | `services/pulse/lib/{modules,nav,control-api}.ts`, `app/api/pageforge/png/[...slug]/route.ts` |
| Roles | Pulse maps `pulse-admins`/`pulse-viewers`, but tenant realms don't provision those groups yet, so no tenant user is `admin` today | `charts/axle-hub/README.md:155-157` |
| Live versions | EC catalog: 1.0.2 was uploaded 2026-09-30 over 1.0.3; 1.0.4 is built. tenant-a: 1.1.1 last seen locally. tenant-c: unknown | Casey; `~/Desktop`, `~/Downloads` |

## 2. Design

### 2.1 Fleet file

```yaml
# spokes/tenant-d/teams-app.yaml
version: 2.0.0            # raise on every change; CI enforces
name:
  short: Tenant D Agent        # <= 30 chars
  full: Tenant D Agent         # <= 100 chars
description:
  short: Tenant D's AI team, in Teams.   # <= 80
  full: Chat with Tenant D's AI agents in Teams ...   # <= 4000
accentColor: "#2E1A5C"
icons: default            # default = Brightwire icons in the template; per-tenant icons are phase 2
```

Everything else is template. The manifest `id` defaults to the bot app id from the secret. An org catalog app that predates this keeps its own id through `appId` in the fleet file: EC's catalog id `9d10e662…` differs from its bot id `5224ad8d…`, and an Update with a different id would be refused.

### 2.2 Build (Control API)

- `services/control-api/templates/teams-app/` holds the template and icons. It moves from `docs/templates/teams-app`, and the docs keep a pointer. `schema/teams-v1.25.json` is vendored.
- `teamsPackage(slug)`: read `spokes/<slug>/teams-app.yaml` at fleet `main` through the GitHub App (record the sha). Read the app id secret. Merge into the template, validate against the vendored schema (ajv), zip with the three files at the root, and hash the result.
- Route `GET /api/tenants/:slug/teams/package` (tenant token for its own slug, hub, operator `integrations:read`). It returns JSON `{version, sourceSha, sha256, filename, zipBase64}`; the package is about 17 KB, so Pulse's JSON-only client keeps working. `?meta=1` omits the zip. It returns 404 `teams_not_configured` when the fleet file or the secret is missing, and 422 with the schema errors when validation fails.
- Audit `teams.package.built` with `{version, sourceSha, sha256, actor}`. The actor is the Pulse user email, passed the way Pulse passes it on requests today.
- The same route serves hub agents later (an mcp-axle `tenants.teams_package` tool) and operators, so nobody zips locally again.

### 2.3 Pulse

- Flag `integrations` (PRD F1) in `lib/modules.ts`, the nav and the admin tab, turned on per spoke in `pulse-values.yaml`.
- `app/admin` Integrations tab → **Microsoft Teams** tile:
  - status: configured / not configured (`?meta=1`);
  - "Package version 2.0.0 · from fleet commit abc1234";
  - a **Download** button;
  - the install steps: Teams admin center → Manage apps → *app* → Update → upload; confirm the version shown; remove and re-add in each host team after an update (RSC consent); in each private channel, Manage channel → Apps → Add, then @mention once;
  - a warning: "Uploading an older zip downgrades the app. Always download from here."
- BFF `app/api/admin/integrations/teams/package/route.ts`: `requireRole("admin")` (TP-D2). It calls the Control API, decodes the zip and streams it as `Content-Disposition: attachment; filename=<slug>-teams-<version>.zip`.

### 2.4 CI

- Fleet `ci/teams_app.py` (stdlib only), run for changed `spokes/*/teams-app.yaml`:
  - required keys and length limits;
  - semver strictly greater than the file on the PR base, and new files start at >= 2.0.0 (TP-D4);
  - `channels.msteams.enabled: true` in the same spoke's `values.yaml`.
- Axle control-api tests: render every fleet fixture plus an edge-length fixture against the schema; check zip layout (three root entries); assert `tier1` is present and the version comes from fleet.

## 3. Cards

| Card | Scope | Done when | Est. USD |
|---|---|---|---|
| TP00 | Casey decisions TP-D1..TP-D6 on the EPIC card | answered | - |
| TP01 | Fleet: `teams-app.yaml` for tenant-a-energy, tenant-c, tenant-d at 2.0.0; `ci/teams_app.py`; ci.yml step (the workflow file goes through Casey's merge per CODEOWNERS) | fleet PR green; a downgrade fixture fails | 15 |
| TP02 | Control API: template move + vendored schema; `teamsPackage`; route + openapi + `HUMAN_ROUTES` scope; audit; tests | tests green in `ci`; output byte-identical across two calls at the same sha | 30 |
| TP03 | Realm roles: provision `pulse-admins`/`pulse-viewers` in tenant realm bootstrap (only if TP-D2 = admins); list who to add per spoke | groups exist on the three spokes; Casey adds members | 15 |
| TP04 | Pulse: `integrations` flag, tab, Teams tile, BFF download route, tests | unit + route tests; screenshot on tenant-a | 30 |
| TP05 | Rollout: images, pins tenant-a (canary) → EC → tenant-c, flags on; download each package and diff it against the rendered expectation | three zips valid; audit events present | 15 |
| TP06 | Docs + cleanup: runbook, template README, Integrations PRD amendment (X3), msteams plan step 5; mark the Desktop/GCS zips superseded | merged | 10 |
| TP07 | Phase 2 (optional, TP-D6): read the installed catalog version with `AppCatalog.Read.All` on each tenant's Graph app; tile shows "installed 2.0.0 / available 2.0.1" | per Casey | 20 |

## 4. Sequence and gates

TP00 → TP01 + TP02 in parallel → TP03 (if needed) → TP04 → TP05 (tenant-a first, then EC, then tenant-c) → TP06. TP07 only on a yes to TP-D6.

EC doesn't wait for this: 1.0.4 (in `gs://example-project-b-tenant-d-docs/teams/`) stays the one to upload now. The 2.0.0 that Pulse serves later is the next update.

## 5. Decisions for Casey

| # | Question | Proposal | Alternative |
|---|---|---|---|
| TP-D1 | Where the package is built | on demand in the Control API from git + secret; nothing stored (2.2) | CI builds on merge and publishes to the docs bucket (needs WIF for fleet CI, and stored copies can go stale) |
| TP-D2 | Who may download | Pulse `admin` role, with TP03 provisioning the realm groups | any signed-in tenant user (the zip holds no secret; simpler, no TP03) |
| TP-D3 | Where in Pulse | Integrations tab (PRD F1) with only the Teams tile for now; amend PRD X3 to "the page builds the package; upload stays manual" | a standalone "Microsoft Teams" admin tab |
| TP-D4 | Version reset | every spoke starts at 2.0.0 so it is above any stray upload (EC 1.0.1-1.0.4, tenant-a 1.1.1, tenant-c unknown) | continue each spoke's own numbering (needs the live versions first) |
| TP-D5 | Name | tile titled "Microsoft Teams" ("Threads" is already Brightwire's chat module in the Pulse menu) | - |
| TP-D6 | Show the installed version | phase 2: grant `AppCatalog.Read.All` on each tenant's Graph app (customer admin consent) | never; the page shows only the git version |

## 6. Cost

Seven build cards at the measured 5-25 USD per card: estimate 120 USD, cap 200 USD. There is no run cost: a download is one GitHub read, one secret read and a zip of about 17 KB.

## 7. Risks

| Risk | Guard |
|---|---|
| The customer uploads an old zip again | filenames carry the version; the tile warns; the Teams admin center refuses a lower version on Update |
| The template changes (a new RSC permission, say) and the served zip changes under the same version | the Control API compares the zip sha256 with the last `teams.package.built` audit event for that version; on a mismatch it returns 409 `version_bump_required` and the tile says "raise the version in fleet". A template change ships with one fleet PR that bumps every Teams spoke |
| Graph app ids differ from the manifest id on older tenants | the build uses the bot app id for `id`, `botId` and `webApplicationInfo`, the same rule as the runbook; an existing catalog app with a different `id` is surfaced as an error, not silently changed |
| Tenant realms have no admin group (TP-D2) | TP03 before TP04 ships; until then the flag stays off |

## 8. Changelog

- v0.2 2026-09-30: implemented. Changes against v0.1: fleet `appId` override (EC); not configured is 200 `{configured:false, reason}`, not 404; schema validation runs in tests (ajv, dev-only) plus a targeted validator at request time; guard is `ci/teams_app_guard.py`; tenant-a-energy and tenant-c wait for their catalog app ids. PRs: earlier changes.

- v0.1 2026-09-30: first draft.
