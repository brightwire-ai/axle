# Pulse framework image (`pulse-spoke`)

The tenant console (PRD 22) as a standardized framework image with tenant content kept outside the
image (PRD 22.1). One image per release; spokes and the hub use the same digest with separate runtime
config and buckets. The hub profile starts with a read-only `/fleet` page (Hub Pulse plan HP00).

| Layer | Where it lives | This repo's part |
|---|---|---|
| Framework image | `services/pulse` (this directory) | Next.js 16 app: dashboards, datasets (DuckDB), PageForge, brand loading, Keycloak OIDC, Control API client |
| Tenant runtime config | fleet `spokes/<slug>/pulse-values.yaml` -> `charts/axle-spoke` ConfigMap `pulse-config` + Secret `pulse-secrets` | `schemas/pulse-config.json`; validated at startup (`lib/config.ts`), fail closed |
| Brand kit | `<slug>-content/brand/` -> `gs://<tenant>-dashboards/brand/` | `lib/brand/remote.ts` reads `brand.json` + logo from the bucket, cached 5 min, falls back to product defaults |
| Kiosk bundles | `<slug>-content/kiosk/<bundleId>/` -> `gs://<tenant>-dashboards/kiosk/<bundleId>@<sha>/` | Served through `/kiosk/<bundleId>[@<sha>]/...` from the bucket (`lib/kiosk.ts`); `kiosk/<bundleId>/current` holds the followed sha. Nothing under `public/kiosk` |
| Dashboards (`pulse.dashboard.v1`) | `gs://<tenant>-dashboards/dashboards/{shared,private,public}/...` | `schemas/pulse-dashboard.v1.json`; every document is validated at load and before persist (`lib/dashboards/store.ts`) |
| Dashboard documents (`pulse.dashboard.v2`, flag `dashboardsV2`) | same bucket paths | `schemas/pulse-dashboard.v2.json`; server-rendered HTML (`components/dashboards/v2`), converter from v1 (`lib/dashboards/v2/convert.ts`, `scripts/convert-dashboard.ts`), `?render=v2` preview of any v1 grid |
| Datasets (`pulse.dataset.v1`) | `gs://<tenant>-datasets/datasets/<name>/manifest.json` + data | `schemas/pulse-dataset.v1.json`; validated at load (`lib/datasets/resolve.ts`) |
| PageForge documents | `gs://<tenant>-docs/documents/...` | unchanged from the legacy app apart from the bucket source |
| Spoke wiki (read-only) | `<slug>-content/wiki/**` -> `gs://<tenant>-docs/documents/wiki/*.md` (content repo `publish`, `docs/runbooks/spoke-wiki.md`) | built-in `/wiki` page (see "Wiki" below) |

## What left the image

Compared with the legacy Pulse, the shared framework contains:

- no legacy direct admin modules: `lib/hub-topology.ts`, billing (`app/api/billing`,
  `lib/billing-api.ts`), model router / model matrix routes, coding seats, plugins, feed, MCP observability;
- no Kubernetes or Secret Manager clients: `lib/k8s-client.ts`, `lib/secret-store.ts`, `lib/spoke-models-config.ts`,
  `app/api/secrets`, `app/api/k8s`, `app/api/admin/restart`, `app/api/diagnostics`, `app/api/runtime` and the
  `@kubernetes/client-node`, `@google-cloud/secret-manager`, `pg` dependencies;
- no tenant material: `public/kiosk/*` bundles, `public/docs-site`, slug lists, tenant hostnames, tenant brand fixtures;
`PULSE_MODE=hub` opens `/fleet` and `/api/hub/*`; `PULSE_MODE=spoke` (the chart default) returns 404 for
those paths. Hub data is read through a Control API token. The `layering` build step still refuses
cluster and Secret Manager clients, and the Dockerfile still excludes tenant content.

Former in-cluster admin actions (model change, credentials, restart, integration enablement) answer
`501 Coming via the Control API` from `app/api/admin/actions/[action]` until the API exposes a tenant route
(`lib/control-api.ts` `PENDING_ACTIONS`). Change requests (`persona`, `integration`, `channel`, `budget`,
`skill-promotion`, `support`) already go to `POST /api/tenants/<slug>/requests`.

## Runtime contract

Environment (rendered by `charts/axle-spoke/templates/pulse.yaml`):

| Variable | Source | Purpose |
|---|---|---|
| `PULSE_MODE` | `pulse.profile` (`spoke` or `hub`) | enables hub-only routes only in the hub profile |
| `PULSE_TENANT_SLUG`, `PULSE_CLIENT_NAME`, `PULSE_PROFILE` | chart | tenant identity for display and Control API paths |
| `PULSE_ADMIN_GROUP`, `PULSE_VIEWER_GROUP` | `pulse.config.*Group` | Keycloak groups mapped to Pulse roles; hub values use `hub-admins` and `hub-viewers` |
| `PULSE_PUBLIC_URL`, `AUTH_URL`, `AUTH_TRUST_HOST` | `pulse.hostname` | canonical https origin; OIDC redirect base |
| `KEYCLOAK_URL`, `KEYCLOAK_REALM`, `KEYCLOAK_CLIENT_ID` | `platform.keycloak.url`, `pulse.config.realm` (default `client-<slug>`) | OIDC issuer `<url>/realms/<realm>`, client `pulse` |
| `PULSE_OIDC_CLIENT_SECRET`, `PULSE_AUTH_SECRET`, `CONTROL_API_TOKEN` | Secret `pulse-secrets` (ExternalSecret from `tenant--<slug>--<KEY>`) | client secret, session key, tenant Control API token |
| `pulse.secrets.controlApiRemoteKey` | chart value (hub override only) | maps a dedicated read-only hub token secret to the `CONTROL_API_TOKEN` environment key |
| `CONTROL_API_URL` | `platform.controlApi.url` | tenant-scoped routes only |
| `PULSE_DASHBOARDS_BUCKET`, `PULSE_DATASETS_BUCKET`, `PULSE_DOCS_BUCKET` | `pulse.config.*Bucket` | tenant buckets; read with the tenant Google identity. `PULSE_DOCS_BUCKET` (`pulse.config.docsBucket`) also turns on the built-in Wiki page in spoke mode |
| `PULSE_MODULES` | `modules.*.enabled` | opted-in module ids |
| `FEATURE_<NAME>` | `pulse.config.featureFlags` | `dashboards`, `publicDashboards`, `pageforge`, `dashboardsV2` (all default off; `dashboardsV2` needs `dashboards`) |
| `<ID>_URL` | `pulse.config.serviceUrls` | link-outs. The primary menu is fixed to Chat, Threads, Boards, CRM, Books (`chat`, `threads`, `boards`, `crm`, `books`; module names `open-webui`, `mattermost`, `planka`, `twenty`, `akaunting` are aliases), rendered disabled with a "not enabled" hint when unset; other ids land under More (`lib/nav.ts`). `serviceUrls.wiki` is ignored while the built-in Wiki page is on (one Wiki entry) |
| `PULSE_IDENTITY_MODE` | chart (`pulse.identity.mode`) | `metadata`: GKE Workload Identity through the metadata server as `ServiceAccount/pulse` (no Kubernetes SA token; the chart also sets `METADATA_SERVER_DETECTION=assume-present`); `credential-file`: external_account credential in `GOOGLE_APPLICATION_CREDENTIALS` (projected KSA token -> STS -> tenant GSA); `workload-identity` (azure, plan unit A3): the webhook-projected Entra token, buckets are `az://<account>/<container>` read through Blob (`lib/objects`); unset with `pulse.identity.enabled: false` -> no identity, bucket-backed routes answer 503 |
| `GOOGLE_APPLICATION_CREDENTIALS` | chart (`pulse.identity.mode: projected-token`) | external_account credential configuration file |
| `PULSE_SCHEMA_DIR` | chart (`/app/schemas`) | published schemas copied into the image |

Roles: `pulse-admin` / `pulse-viewer` from realm roles or from groups `pulse-admins` / `pulse-viewers`
(`groups` claim). Admins write shared dashboards, open change requests and read the audit stream.

Health: `GET /api/healthz` (liveness), `GET /api/readyz` (config validates, secrets present; no network; reports
`identity: metadata|credential-file|adc|none`, never a principal).

## Wiki

Spoke menu, under Other with the console pages: Wiki, PageForge, Website, Admin (`lib/nav.ts`). The Wiki
entry (icon `menu_book`) shows in spoke mode whenever `PULSE_DOCS_BUCKET` is set; there is no feature
flag, and the hub never shows it. Without the bucket (or on the hub) `/wiki` and `/api/wiki` answer 404
in the middleware like any disabled feature. With the built-in page on, a `serviceUrls.wiki` link-out is
dropped so the menu never lists two Wiki entries.

- Source: `documents/wiki/**/*.md` in the docs bucket, as the content repo's `publish` workflow writes it.
  `README.md` at the wiki root (the template's style guide) and non-`.md` objects (`_category_.json`) are
  not pages. Read-only: Pulse never writes under `documents/wiki/`.
- Pages: `/wiki` is `index.md` (or the first page), `/wiki/<path>` is `<path>.md`, folders become groups
  in the page list. Titles: front matter `title`, else the first `# ` heading, else the file name; order:
  index, then front matter `sidebar_position`, then title.
- Rendering (`lib/wiki/markdown.ts`): markdown-it with raw HTML off (escaped as text); links limited to
  http(s), mailto, `#anchors` and relative `.md` links (rewritten to `/wiki/...`; links leaving
  `documents/wiki/` render as text); external links open in a new tab with `rel="noopener noreferrer"`;
  images https only. Page paths are validated (`lib/wiki/paths.ts`): no `..`, no absolute paths, `.md` only.
- Access: the same session as the other console pages (middleware + `auth()` on the page). `GET /api/wiki
  [?page=<path>.md]` returns the page list and the rendered page as JSON (400 invalid path, 404 unknown
  page, 500 bucket error).
- States: "No wiki published yet" when `documents/wiki/` has no pages; an error panel when the bucket read
  fails (identity or permissions).

## Dashboard documents (pulse.dashboard.v2)

Behind `featureFlags.dashboardsV2`. A v2 dashboard is a document, not a grid: header (eyebrow, title,
summary, as-of), then blocks in reading order (`section`, `text`, `kpis`, `chart`, `table`, `columns`,
`callout`, `vega` escape hatch, `embed` for kiosk bundles). The page resolves every `dataSource` on the
server through the unchanged dataset contract (`lib/dashboards/v2/resolve.ts`) and renders HTML
(`components/dashboards/v2/document.tsx`); the small SVG/HTML chart layer (`lib/dashboards/v2/charts.ts`)
follows the dataviz method (validated categorical palette in `palette.ts`, thin marks, legend for >= 2
series, a table twin under every chart, hover layer added client-side). Brand chrome comes from the tenant
kit; series colors do not.

- Store: v2 documents are validated against `schemas/pulse-dashboard.v2.json` at load and before persist;
  with the flag off they are skipped in lists with a warning (v1 grids are untouched either way).
- Preview: with the flag on, every v1 grid gets `?render=v2` (converted on the fly, nothing stored) and
  `?theme=dark` selects the dark steps.
- Convert: `npx tsx scripts/convert-dashboard.ts <grid.v1.json> <doc.json> [--id <new-id>]` writes a
  validated document for a tenant content repo. `npx tsx scripts/preview-document.tsx <doc.json>
  <rows.json> <out.html>` renders a standalone HTML preview with supplied rows (design review, screenshots).
- Public path: v2 documents are not minted public yet (`/api/dashboards/public/mint` answers 422).

## Per-dataset audience (`pulse.dataset.v1`, PL Q8)

Datasets carry an optional `audience` object in `manifest.json` (`schemas/pulse-dataset.v1.json`,
validated in `lib/datasets/manifest.ts` and enforced server-side in `lib/datasets/audience.ts`):

- **Omitted or `{ "scope": "all_signed_in" }`** (default): any signed-in tenant user may query the
  dataset, preserving full backward compatibility with existing manifests.
- **Restricted `{ "scope": "groups", "groups": ["managers"], "roles": ["spoke-admin"] }`**:
  - Must specify at least one non-empty `groups` or `roles` array (empty lists, blank/slash-only
    entries, and unknown scopes fail validation closed).
  - Cannot be combined with `publicSafe: true` (rejected by schema/manifest validation and
    unconditionally refused with HTTP `403` on public share-token and standalone kiosk routes, and
    HTTP `422` on `/api/dashboards/public/mint`).
  - Matching is case-insensitive and uses the final path segment for Keycloak group paths
    (`/org/Managers` matches `managers`).
  - **No implicit admin bypass**: consistent with Pulse's explicit role model, `pulse-admin` and
    `spoke-admin` do not bypass a restricted audience unless explicitly listed in `roles` or
    `groups`. Hub operator (`operator: true`) and single-path dashboard preview (`viewerOnly: true`)
    sessions are always refused on restricted datasets.
  - Denied callers on `POST /api/datasets/[name]/query` receive HTTP `403` with
    `{ "code": "dataset_audience_forbidden" }` and no row data or audience details; server-rendered
    v2 documents return a non-leaky per-block restriction error.

## Develop

```
npm ci
npm test            # vitest, 220+ tests
npm run typecheck   # tsc --noEmit
npm run lint
npm run build       # next build (standalone)
```

Schemas resolve from `../../schemas` in the checkout and from `/app/schemas` in the image.

## Build and publish

`cloudbuild.yaml` (context = repository root): test, layering check, docker build (`Dockerfile`, Node 24,
non-root, read-only root), smoke (boots with a fake tenant env, `/api/healthz` 200, `/api/readyz` 200), push,
digest, cosign sign with the hub's KMS key. The fleet pins the digest in `spokes/<slug>/pulse-values.yaml`
(`images.pulse`) until it graduates to `versions.yaml`.

Runbook: `docs/runbooks/pulse-tenant-content.md`.
