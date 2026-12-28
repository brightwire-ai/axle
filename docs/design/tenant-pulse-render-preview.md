# Tenant-scoped Pulse dashboard render and PR preview

Design note for Spoke Build Lane Phase 3 units **L301** and **L302** (requirements **PL F7** and **PL Q6** in [the spoke build lane PRD](../prd/spoke-build-lane-prd.md)).

## 1. Purpose

Spoke agents can already render their own tenant website at desktop and mobile widths (`GET /api/tenants/:slug/site-render`), but signed-in Pulse rendering (`GET /api/tenants/:slug/pulse-render`, MS11) admits only a hub-realm `hub-admin` human or the hub token. Because a Pulse session can read every dataset in the tenant, opening general Pulse rendering to tenant tokens would expose `/admin`, account configuration, and other non-dashboard pages.

This design adds a strictly scoped, read-only rendering path so a tenant token can:

1. Render a published dashboard on its own Pulse (`/dashboards/<section>/<id>`) at one or more viewports (default `1280` and `390` widths), returning PNG (base64), visible text, HTTP status, page title, and console errors.
2. Render a pull request preview of a candidate `pulse.dashboard.v2` document from the tenant's content repository at the PR's head SHA (or an explicit commit SHA) **before merge**, without modifying git or publishing to the tenant's dashboards bucket.

No new always-on workload, database table, or volume is introduced (PRD **N4**). Existing hub-admin `GET /api/tenants/:slug/pulse-render` remains unchanged.

## 2. Read-only service identity and ticket scoping

Every tenant dashboard render or preview signs in to Pulse using a fixed, non-human, read-only service identity:

- **Identity**: `dashboard-renderer@axle.invalid`
- **Role**: `role: 'viewer'` (`roles: ['pulse-viewer']`), `viewerOnly: true`, zero admin or hub roles (`isAdmin()` is unconditionally `false`, `requireRole('admin')` always returns `403`, and no Keycloak access or refresh token is ever stored in the session).
- **Single-use ticket**: 32 cryptographically random bytes (base64url), stored in Control API process memory **only as a SHA-256 hash**, TTL 120 seconds, bound to `{ slug, email, role: 'viewer', viewerOnly: true, allowedPath, scope }`.
- **Single-path enforcement (defense in depth)**:
  1. Control API validates the requested path before minting any ticket.
  2. Pulse's `axle-operator` Credentials provider consumes the ticket through `POST /api/tenants/:slug/pulse/operator-tickets/consume` using Pulse's own tenant service token (never a persona token, never another tenant's token) and rejects any reply whose `role !== 'viewer'` or whose `viewerOnly: true` grant lacks a valid `/dashboards/...` `allowedPath`.
  3. Pulse persists `viewerOnly: true` and `allowedPath` into the short-lived (15-minute maximum) Auth.js JWT session and refuses to widen roles or clear the path scope on subsequent requests.
  4. Pulse `middleware.ts` enforces `operatorMayRequest(method, pathname, { viewerOnly, allowedPath })`:
     - `GET`, `HEAD`, and `OPTIONS` are admitted **only** when `pathname === allowedPath`. Any request to `/admin`, `/website`, `/`, `/kiosk/...`, or another dashboard returns `403`.
     - `POST` is admitted **only** on `/api/datasets/:name/query` (read-only dataset query) and `/api/auth/signout`. Kiosk bridge POSTs (`/kiosk-api/...`) and all mutations (`POST`, `PUT`, `PATCH`, `DELETE`) return `403`.
- **Ticket hygiene**: The ticket travels in the sidecar `POST /render` request body (never in a logged query string), is scrubbed from the render response and any error string, is excluded from all audit records, and is unconditionally revoked in `finally` when the render finishes.

## 3. Strict path allowlist

| Route | Caller auth | Allowed paths | Refused paths |
|---|---|---|---|
| `GET /api/tenants/:slug/dashboards/render` | Tenant token for `:slug`, or hub token (`requireTenantScope`). Other tenants, hub agents, runners, and humans get `403`. | `/dashboards/<section>/<id>` (slug-validated `<section>` and `<id>`, optional query params `v=shared`, `theme=light\|dark`, `render=v2`) and `/dashboards/preview`. | `/admin`, `/website`, `/`, `/kiosk/**`, `/api/**`, `v=private` (`403`); traversal (`..`, `%2e%2e`), backslashes, protocol-relative URLs, schemes, control chars, or paths > 512 chars (`400`). |
| `GET /api/tenants/:slug/dashboards/preview` | Tenant token for `:slug`, or hub token (`requireTenantScope`). | Content-repo-relative `.json` paths under `dashboards/**` (e.g. `dashboards/ops/health.json`). | `kiosk/**`, secret paths (`.env`, `*.pem`, `secrets/**`), paths outside `dashboards/**` (`403`); non-`.json`, leading `/`, `..`, backslashes, or missing `pr`/`sha` (`400`). |
| `GET /api/tenants/:slug/pulse-render` | Unchanged (MS11): hub-realm `hub-admin` human or hub token only. Tenant tokens get `403`. | Any same-origin Pulse path (hub-admin operator inspection). | Unchanged (`400` on invalid path; `403` for non-hub-admin callers). |

## 4. Dashboard PR preview flow (before merge)

1. Caller invokes `GET /api/tenants/:slug/dashboards/preview?pr=<number>&path=dashboards/<section>/<id>.json` (or passes `sha=<40-hex-sha>` instead of `pr`; if both are passed, `sha` must equal the PR's head SHA or the request fails with `409`).
2. Control API looks up the tenant's content repository from `RUNNER_TENANT_REPOS` (`tenantPolicies[slug]`). If the tenant has no configured content repository, it fails closed with `403`.
3. When `pr` is given, Control API reads PR metadata via the GitHub App (`github.pullRequest(repo, pr)`) to obtain `headSha`. Nothing is merged, pushed, or written to git.
4. Control API reads `path` from `repo` at `headSha` (`github.contentsEntry` / `github.getFile`), enforcing `REPOS_MAX_FILE_BYTES` (default 256 KiB) and rejecting directories (`400`), missing files (`404`), oversized files (`413`), and binary/symlink/submodule entries (`415`).
5. Control API validates the candidate JSON with `validateDashboardPreviewDocument()` (sharing the strict `pulse.dashboard.v2` rules from `automerge.js`):
   - Must parse as a JSON object declaring `"schema": "pulse.dashboard.v2"`.
   - Refuses `pulse.dashboard.v1` or unknown schemas (`422`).
   - Refuses any `embed` block or `html-kiosk` panel anywhere in the block tree (`422`).
   - Refuses `visibility: "public"` (`422`).
   - Fails closed on unknown top-level keys, disallowed block properties, invalid block ids, invalid dataset slugs, or depth/block-count caps (`422`).
6. For each requested viewport width (default `[1280, 390]`, bounded to `320..1920`, max 4 widths per request):
   - Control API mints a single-use `previewToken` in `DashboardPreviews` (SHA-256 hashed in memory, TTL 120 s, slug-bound) holding the validated document and `{ repo, path, sha, pr, theme }`.
   - Control API mints a single-use read-only viewer ticket bound to `allowedPath: '/dashboards/preview'` and `path: '/dashboards/preview?token=<previewToken>&theme=<theme>'`.
   - Control API asks the tenant sidecar (`POST /render`) to render `<pulseOrigin>/auth/operator?ticket=<ticket>&next=<previewTargetPath>` in an isolated headless Chromium context.
   - Pulse signs in the scoped viewer-only session, redirects to `/dashboards/preview?token=<previewToken>&theme=<theme>`, and `app/dashboards/preview/page.tsx` atomically consumes the preview token via `POST /api/tenants/:slug/pulse/dashboard-previews/consume` (authenticated with Pulse's own tenant service token; another tenant or persona token is refused with `403`).
   - Pulse re-validates the candidate document with `validateDashboardPreviewDoc()` (defense in depth), resolves dataset queries server-side via `resolveDocumentData()`, and renders `<DashboardDocument>` with a read-only PR preview banner showing PR number, short commit SHA, and file path.
   - Control API scrubs both `ticket` and `previewToken` from the reply and error messages, and revokes both in `finally`.

Pulse also exposes `POST /api/dashboards/preview` (signed-in viewer only, zero writes) to validate a candidate `pulse.dashboard.v2` JSON document and return its resolved dataset payload or `422` validation errors.

## 5. Audit events

Every completed render appends one audit event to the Control API audit stream. Image bytes, raw tickets, preview tokens, and raw dashboard JSON are **never** stored in audit records.

| Event | Subject | Recorded metadata (`data`) |
|---|---|---|
| `pulse.dashboard-rendered` | Normalized Pulse dashboard path (e.g. `/dashboards/ops/health`) | `path`, `allowedPath`, `identity`, `role` (`viewer`), `viewerOnly` (`true`), `widths`, `height`, `fullPage`, `signedIn`, `status`, `consoleErrors` (count) |
| `pulse.dashboard-preview-rendered` | Repo-relative dashboard path (e.g. `dashboards/ops/health.json`) | `repo`, `path`, `sha`, `pr`, `dashboardId`, `section`, `theme`, `identity`, `role` (`viewer`), `viewerOnly` (`true`), `widths`, `height`, `fullPage`, `signedIn`, `previewConsumed`, `status`, `consoleErrors` (count) |

Existing hub-admin renders continue to emit `pulse.rendered`.

## 6. Rollout notes

- **Control API**: No new required environment variables. Uses the existing `SIDECAR_URL_TEMPLATE`, `PULSE_URL_TEMPLATE`, `RUNNER_TENANT_REPOS`, and GitHub App configuration.
- **Pulse**: No new required environment variables. Uses the existing `CONTROL_API_URL`, `CONTROL_API_TOKEN`, `PULSE_TENANT_SLUG`, and `FEATURE_DASHBOARDS` / `FEATURE_DASHBOARDS_V2` flags.
- **Sidecar loopback proxy follow-up**: Exposing `GET /api/tenants/:slug/dashboards/render` and `GET /api/tenants/:slug/dashboards/preview` to spoke personas through the sidecar loopback proxy (`services/sidecar/src/controlproxy.js`) adds `dashboards` as a `GET`-only resource in a separate focused sidecar change.

## 7. PL F7 acceptance test matrix

| # | Acceptance criterion | Expected outcome | Test coverage |
|---|---|---|---|
| 1 | Fixture dashboard renders at `1280` and `390` through a tenant token | HTTP `200`, PNG base64 image, visible text, title, status, and console errors returned for both `1280` and `390`; read-only `viewerOnly` ticket consumed and revoked; audited as `pulse.dashboard-rendered` | `services/control-api/test/tenant_pulse_render.test.js` |
| 2 | Pull request preview renders before merge at PR head SHA | HTTP `200`, PR head SHA read from tenant content repo without merging, candidate `pulse.dashboard.v2` validated and consumed once by tenant Pulse, both ticket and preview token scrubbed and revoked, audited as `pulse.dashboard-preview-rendered` | `services/control-api/test/tenant_pulse_render.test.js`, `services/pulse/lib/__tests__/dashboard-preview.test.ts` |
| 3 | Another tenant's token is refused | HTTP `403` on dashboard render, dashboard preview, operator-ticket consume, and dashboard-preview consume | `services/control-api/test/tenant_pulse_render.test.js` |
| 4 | `/admin` and non-dashboard paths are refused | HTTP `403` on `/admin`, `/website`, `/`, `/kiosk/...`, `v=private`, and `kiosk/**` preview paths; HTTP `400` on traversal (`..`, `%2e%2e`) and non-same-origin URLs; Pulse middleware returns `403` for any path outside `allowedPath` | `services/control-api/test/tenant_pulse_render.test.js`, `services/pulse/lib/__tests__/dashboard-preview.test.ts` |
| 5 | `embed`, `html-kiosk`, `public`, and v1 preview documents fail closed | HTTP `422` before any ticket is minted or sidecar called; Pulse `validateDashboardPreviewDoc` and `POST /api/dashboards/preview` independently refuse the same documents | `services/control-api/test/tenant_pulse_render.test.js`, `services/pulse/lib/__tests__/dashboard-preview.test.ts` |
| 6 | Existing hub-admin `GET /api/tenants/:slug/pulse-render` stays intact | Hub-realm `hub-admin` and hub token still receive `200`; tenant tokens still receive `403`; existing MS11 consume contract unchanged | `services/control-api/test/pulserender.test.js`, `services/control-api/test/tenant_pulse_render.test.js` |
