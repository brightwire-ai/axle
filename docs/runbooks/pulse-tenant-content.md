# Runbook: Pulse framework image and tenant content (PRD 22.1)

How a spoke gets its Pulse console, where each layer lives, and what to do when something is missing.
Reference deployment: the `canary` spoke on `example-project-b` at `https://canary-pulse.axle.example.com/`.

## Layers

| Layer | Owner | Lives in | Changed by |
|---|---|---|---|
| Framework image `pulse-spoke` | platform | `axle/services/pulse` -> `us-central1-docker.pkg.dev/<project>/axle-images/pulse-spoke@sha256:...` (cosign, KMS `axle/cosign`) | axle PR + `services/pulse/cloudbuild.yaml`; the fleet pins the digest |
| Tenant runtime config | hub admin | fleet `spokes/<slug>/pulse-values.yaml` (`pulse.*`, `images.pulse`, `platform.keycloak.*`) -> ConfigMap `pulse-config`, Secret `pulse-secrets` | fleet PR; Argo syncs |
| Brand kit | tenant | `<slug>-content/brand/` -> `gs://<project>-<slug>-dashboards/brand/` | content repo PR; CI publishes on merge |
| Kiosk bundles | tenant (reviewed) | `<slug>-content/kiosk/<bundleId>/` -> `gs://.../kiosk/<bundleId>@<sha>/` + `kiosk/<bundleId>/current` | content repo PR; never in the image. Every bundle file is public (no sign-in) and is served with a sandbox Content-Security-Policy, so a bundle never carries data and gets data only through the postMessage bridge. |
| Dashboards `pulse.dashboard.v1` | tenant admins, agents, content repo | `gs://.../dashboards/{shared,private,public}/...` | Pulse UI (`PUT /api/dashboards/doc/...`), content CI (shared only), bucket versioning |
| Dashboard documents `pulse.dashboard.v2` (flag `dashboardsV2`) | same as v1; personas via runner PRs to `<slug>-content/dashboards/` | same bucket paths | same write paths; content CI validates by `doc.schema`; `axle services/pulse/scripts/convert-dashboard.ts` migrates a v1 grid (PRD `docs/prd/pulse-dashboards-redesign.md`) |
| Datasets `pulse.dataset.v1` | tenant producers | `gs://<project>-<slug>-datasets/datasets/<name>/manifest.json` + data | `datasets.producers[]` CronJobs of the spoke chart (section "Dataset producers" below; `<slug>-content/datasets/` declares them for the tenant) |
| PageForge documents | tenant | `gs://<project>-<slug>-docs/documents/...` | Pulse UI |

Schemas: `axle/schemas/pulse-dashboard.v1.json`, `pulse-dashboard.v2.json`, `pulse-dataset.v1.json`, `pulse-dataset-producer.v1.json`, `pulse-config.json`. The image
validates runtime config at startup (fail closed) and every dashboard / manifest at load; invalid content
is skipped in lists with a `console.warn` naming the object, and refused on write with HTTP 422.

## Conventions

- Hostname: `<slug>-pulse.<domain>` (`canary-pulse.axle.example.com`). The tenant hostname
  (`tenant.hostname`) belongs to the agent gateway's HTTPRoute, and a second label
  (`pulse.<slug>.<domain>`) would fall outside the hub's single-level wildcard certificate.
- Realm: `client-<slug>`, OIDC client `pulse`, groups `pulse-admins` / `pulse-viewers` (claim `groups`
  from the realm's default `groups` scope). Realm roles `pulse-admin` / `pulse-viewer` are honoured too.
- Identity: the pod runs as `ServiceAccount/pulse` (WI annotation `iam.gke.io/gcp-service-account:
  tenant-<slug>@`) with no Kubernetes ServiceAccount token. With `pulse.identity.enabled: true` and the
  default `pulse.identity.mode: metadata`, Application Default Credentials come from the GKE metadata
  server as the tenant GSA: the chart sets `PULSE_IDENTITY_MODE=metadata` and
  `METADATA_SERVER_DETECTION=assume-present`, and the pulse NetworkPolicy adds one egress rule to
  `169.254.169.254:80` for pods labelled `axle.dev/component=pulse` only (the gateway pod keeps no
  metadata route; the admission policy `axle-no-sa-token-automount` is untouched because nothing mounts
  a token). Prerequisite: the Workload Identity binding `<pool>[spoke-<slug>/pulse] -> tenant-<slug>@`
  (Terraform identities module `standard_bindings`; applied for the canary on 2026-09-21). The
  alternative `mode: projected-token` is the sidecar's chain (projected KSA token -> STS ->
  `iamcredentials.generateAccessToken`, `pulse-gcp-credential`) for clusters without the GKE metadata
  server; it stays denied by `axle-no-sa-token-automount` until that policy admits an audience-scoped
  token in the `pulse` container (proposal in the status doc, finding 25). `/api/readyz` reports the
  mode (`identity: metadata|credential-file|none`), never a principal.
- Control API: Pulse uses the tenant token (`tenant--<slug>--CONTROL_API_TOKEN`) for
  `GET /api/tenants/<slug>`, `GET .../audit`, `GET/POST .../requests`. Former in-cluster actions answer
  `501 Coming via the Control API` (`services/pulse/lib/control-api-types.ts` `PENDING_ACTIONS`).

## Enable Pulse on a spoke

1. Secrets (operator, until the Control API owns them):
   - `tenant--<slug>--PULSE_AUTH_SECRET`: `openssl rand -base64 48 | gcloud secrets versions add ... --data-file=-`
   - `tenant--<slug>--PULSE_OIDC_CLIENT_SECRET`: the Keycloak client secret (step 2).
   - `tenant--<slug>--CONTROL_API_TOKEN` already exists (minted by the Control API for the sidecar).
2. Keycloak client (realm bootstrap pattern). Declarative form, fleet `hub/values.yaml`:
   ```yaml
   keycloak:
     realmBootstrap:
       tenantRealms:
         - slug: <slug>
           clients:
             - clientId: pulse
               redirectUris: [https://<slug>-pulse.<domain>/*]
               webOrigins: [https://<slug>-pulse.<domain>]
   ```
   The `hub` Application's realm bootstrap hook Job (Sync phase, wave 4) converges the client and writes
   `platform/tenant--<slug>--keycloak-client-pulse`. Copy the value into Secret Manager without
   displaying it:
   ```
   kubectl -n platform get secret tenant--<slug>--keycloak-client-pulse -o jsonpath='{.data.clientSecret}' | base64 -d \
     | gcloud secrets versions add tenant--<slug>--PULSE_OIDC_CLIENT_SECRET --data-file=-
   ```
   Groups `pulse-admins` / `pulse-viewers` and the first admin user are created the same way (or through
   the admin REST API from an operator session, as done for the canary on 2026-09-21; temp password in
   `tenant--<slug>--ADMIN_TEMP_PASSWORD`, `UPDATE_PASSWORD` required at first login).
   **Future owner: the Control API** (realm and client provisioning, secret minting into Secret Manager).
3. Fleet `spokes/<slug>/pulse-values.yaml`:
   ```yaml
   images:
     pulse: us-central1-docker.pkg.dev/<project>/axle-images/pulse-spoke@sha256:<digest>
   platform:
     keycloak:
       url: https://auth.<domain>
       egressCidrs: [<edge ip>/32]
   pulse:
     enabled: true
     hostname: <slug>-pulse.<domain>
     config:
       realm: client-<slug>
       featureFlags: { dashboards: true, dashboardsV2: true, publicDashboards: false, pageforge: false }
       # Primary menu, fixed order Chat, Threads, Boards, CRM, Books (keys chat, threads, boards, crm, books);
       # an unset key renders disabled with a "not enabled" pill. Set books to https://<slug>-books.<domain>
       # only where the akaunting module is enabled (spokes/<slug>/modules.yaml).
       serviceUrls: { boards: https://..., chat: https://..., books: https://... }
       dashboardsBucket: <project>-<slug>-dashboards
       datasetsBucket: <project>-<slug>-datasets
       docsBucket: <project>-<slug>-docs
   ```
4. Merge; Argo syncs `spoke-<slug>`. Check `kubectl -n spoke-<slug> get pods,httproute,externalsecret`,
   then `https://<slug>-pulse.<domain>/api/healthz` (200), `/api/readyz` (200 JSON), and `/` (redirect to
   `/auth/signin`, whose SSO button goes to `auth.<domain>/realms/client-<slug>`).

## Tenant content repo

Create `brightwire-ai/<slug>-content` (private) from the canary layout: `brand/`, `kiosk/`, `datasets/`,
`dashboards/`, `.github/workflows/publish.yml`, branch protection with `secrets (gitleaks)` and
`schema validation` required and admins enforced. CI validates dashboards against the schema fetched from
`axle` `main` (vendored fallback) and publishes on merge through GitHub OIDC -> Workload Identity
Federation (pool `github-actions`, provider `github-oidc`, attribute `repository == brightwire-ai/<slug>-content`)
impersonating `content-publisher@<project>`, which holds `roles/storage.objectAdmin` on the tenant's
dashboards and docs buckets (Terraform identities module; live for the canary since 2026-09-21). A failed
publish run can be re-run with `gh run rerun <id> --failed`; Pulse's brand cache is 5 minutes.

Per-tenant publisher identities (opt-in, `content_publisher_isolation`): `<slug>-content` can publish as
`cp-<slug>@<project>`, which holds `roles/storage.objectAdmin` only on that tenant's dashboards and docs buckets.
See [`content-publisher-identities.md`](content-publisher-identities.md).

## Platform dataset: `projects` (spoke project workflow)

> **No public data producer yet.** The public repository does not ship a dataset producer. Until one ships, nothing
> writes the `fleet-health`, `fleet-spend` and `fleet-projects` datasets (or a spoke's `projects` dataset) on a public
> install, so the hub fleet dashboards (`ops/fleet-health`, `finance/cost-command`, `ops/project-command`) and the
> project dashboards render empty panels. The documents and manifests here are the contract a producer must meet.

Every spoke that runs projects on its boards publishes one platform-defined dataset, `projects`
(`pulse.dataset.v1`, parquet; spoke project workflow PRD v0.2 7.1 and 5.9; plan C05): **one row per
card and one per board**, taken hourly by the dataset-producer CronJob (plan C50) from the board
summary through the governed gateway, joined with the deterministic sweep's findings, runner states
and window spend from the Control API. It feeds the `Projects overview` and `Process health`
dashboards (plan C51) and the wiki `projects.md` page. The example manifest is
`docs/templates/datasets/projects/manifest.json`; `services/pulse/lib/datasets/__tests__/projects-manifest.test.ts`
pins it to `validateManifest()` and to `schemas/pulse-dataset.v1.json` and keeps the column set
complete, so a column change is a change to both files.

**`publicSafe: false`, always.** Rows name personas, humans, spend and open findings; the dataset
may back tenant dashboards behind SSO only and must never be bound to a public dashboard. The
producer writes `datasets/projects/manifest.json` and `datasets/projects/<latestVersion>.parquet`
into the tenant datasets bucket; the example carries placeholder timestamps and `rowCount: 0`, no
tenant, hostname or business content.

Columns (48); board rows carry the EPIC header fields and the board-level metrics, card rows carry
their state block and the last report:

| Column | Type | Meaning |
|---|---|---|
| `row_kind` | varchar | card or board: one row per card and one per board (PRD 7.1); board rows carry the EPIC header fields and the board-level metrics |
| `board` | varchar | Board title as shown on the Planka board list |
| `board_id` | varchar | Planka board id (stable key for joins with the Boards page deep link) |
| `board_type` | varchar | project or workflow (board-conventions section 1) |
| `card` | varchar | Card number on the board (EPIC, P1..P4, C01, C01.1); null on board rows |
| `card_id` | varchar | Planka card id; null on board rows |
| `title` | varchar | Card title after the number, or the board title on board rows |
| `archetype` | varchar | card-state.v1 archetype: dashboard, memo, website, platform, skills, code, docs, other |
| `phase` | varchar | Plan phase from the state block (R0, H, R3) |
| `list` | varchar | List the card sits in (the state): Backlog, In Progress, QA, Question, Blockers, Human Review, Done or the workflow-board lists |
| `status` | varchar | card-state.v1 status field; the sweep flags a mismatch with list |
| `days_in_list` | integer | Whole days since the card entered its current list |
| `assignee` | varchar | Planka user name of the assignee (persona id or coding-agent); null when unassigned |
| `due_date` | date | Card due date; null when unset |
| `labels` | varchar | Comma-separated fixed labels on the card (lane:coder, needs-human, tier:budget, risk:R1) |
| `last_report_author` | varchar | Author of the most recent ## REPORT or ## REVIEW comment; null when none |
| `last_report_age_h` | double | Hours since the most recent ## REPORT or ## REVIEW comment; null when none |
| `last_report_kind` | varchar | qa, question, blocked, approve, changes or escalate from the last report or review; null when none |
| `owner` | varchar | Driving persona id from the EPIC header (board rows) or the card owner |
| `reviewer` | varchar | Reviewer persona id from the EPIC header; null on single topology |
| `human` | varchar | Named human for the human gates, from the EPIC header |
| `risk_class` | varchar | R0, R1 or R2 |
| `tier` | varchar | budget or premium (PRD 6.2), recorded for the rework audit |
| `owner_type` | varchar | coder, persona or human |
| `topology` | varchar | single, owner+reviewer, owner+contributors+merge or pipeline; stamped on the EPIC, copied to board rows |
| `depends_on` | varchar | Comma-separated card numbers this card waits for |
| `estimate_usd` | double | Development estimate from the plan; on board rows the EPIC total |
| `cap_usd` | double | Planning ceiling (default 1.5 x estimate); over it the sweep posts an `OVER_CAP` warning, nothing stops |
| `window_spend_usd` | double | Tenant spend from EPIC start to snapshot, written by the sweep only (D7); null until the first sweep |
| `run_cost_monthly_usd` | double | Monthly run cost of the deliverable once shipped, from the plan |
| `runner_id` | varchar | Control API runner id for lane:coder cards; null otherwise |
| `runner_state` | varchar | Runner state mirrored from the Control API (queued, running, succeeded, failed); null when no runner |
| `pr_url` | varchar | Pull request link from the last coding-agent report; null when none |
| `sweep_rule` | varchar | Last sweep rule that fired for this card or board (stalled, over-estimate, missing-report, list-status-mismatch, ...); null when none |
| `sweep_fired_at` | timestamp | When that rule last fired; null when none |
| `sweep_findings_open` | integer | Open sweep findings on this card (board rows: on the whole board) |
| `cycle_time_h` | double | Intake to Done in hours for boards; card creation to Done for cards; null while open |
| `phase_cycle_time_h` | double | Hours the card or board spent in its current phase so far, or in total once Done |
| `cost_variance_usd` | double | window_spend_usd minus estimate_usd (board rows); null until the first sweep |
| `cost_variance_pct` | double | cost_variance_usd as a percentage of estimate_usd; null when the estimate is zero |
| `human_interventions` | integer | Count of human comments and Human Review passes on this card or board |
| `review_rounds` | integer | Number of ## REVIEW comments on the card; board rows sum them |
| `review_reason_mix` | varchar | Comma-separated reason tags from ## REVIEW changes comments, with counts (scope:2,tests:1) |
| `rework_by_tier` | varchar | Rework rounds split by tier (budget:1,premium:0) for the tier audit (PRD 6.2) |
| `stall_rate` | double | Board rows: share of cards that fired a stall rule at least once; null on card rows |
| `recovery_success` | boolean | True when the last sweep finding was resolved without reaching Human Review; null when no finding |
| `sweep_overhead_pct` | double | Board rows: bounded-turn spend as a percentage of window_spend_usd; null until the first bounded turn |
| `snapshot_at` | timestamp | When the producer took this snapshot |

## Dataset producers (`datasets.producers[]`, plan C50)

> **No public data producer yet.** The public repository does not ship a dataset producer. Until one ships, nothing
> writes the `fleet-health`, `fleet-spend` and `fleet-projects` datasets (or a spoke's `projects` dataset) on a public
> install, so the hub fleet dashboards (`ops/fleet-health`, `finance/cost-command`, `ops/project-command`) and the
> project dashboards render empty panels. The documents and manifests here are the contract a producer must meet.

Pulse is bucket-read-only by design (`lib/datasets/resolve.ts`), so a spoke produces what it shows with
**one CronJob per dataset** rendered by `charts/axle-spoke/templates/cronjob-dataset-producer.yaml`. Nothing
renders while the list is empty.

| Piece | Where | Notes |
|---|---|---|
| Script | `services/dataset-producer/producer.mjs` (chart copy `charts/axle-spoke/files/dataset-producer/`, byte-identical by test) | fetch JSON -> rows in the manifest's columns -> parquet (DuckDB) -> `datasets/<name>/<version>.parquet` (immutable, `ifGenerationMatch=0`) + `datasets/<name>/manifest.json` (`latestVersion`, `rowCount`, `refresh.lastUpdated`, `createdAt` kept): `publish.ts` semantics |
| Image | `datasets.image`, default `images.pulse` | the Pulse image already ships node 24 and `@duckdb/node-api` under `/app/node_modules`; the script is a ConfigMap mount, so no new image and no image build per change |
| Identity | pod `ServiceAccount/pulse`, `automountServiceAccountToken: false` | Workload Identity to the tenant GSA through the GKE metadata server: the same binding Pulse needs (`pulse.identity.enabled`, mode `metadata`); the NetworkPolicy `dataset-producer` opens the Control API, Google APIs and `169.254.169.254:80` for producer pods only. `datasets.serviceAccountName` may name another KSA that carries its own binding |
| Source credential | `AXLE_CONTROL_API_TOKEN` from `pulse-secrets/CONTROL_API_TOKEN` (`secretKeyRef`; `datasets.controlApi.tokenSecret` overrides) | the template renders no Secret and no literal. The sidecar's loopback Control API proxy answers callers inside the gateway pod only, so a CronJob pod cannot use it; `http` sources carry no credential at all |
| Manifest | kind `projects`: the platform manifest `docs/templates/datasets/projects/manifest.json` (chart copy `files/datasets/projects/`); kind `rows`: the entry's inline `manifest` | `manifest.name` must equal the producer name; the producer forces `publicSafe: false` on `projects` |
| Bounds | `concurrencyPolicy: Forbid`, `backoffLimit`, `activeDeadlineSeconds`, resource limits, `emptyDir` scratch with a size limit | per-chart defaults under `datasets.*`, per-entry `resources` and `activeDeadlineSeconds` |

**`projects` (kind `projects`)**: the source is the deterministic sweep's read model
`GET /api/tenants/<slug>/projects` (plan C20; 503 until the Control API's `SWEEP_TENANTS` names the tenant), one
row per card and one per board as documented above. Board rows carry the EPIC header (`owner`, `reviewer`,
`human`, `topology`, `estimate_usd`, `cap_usd`, `window_spend_usd`), `cost_variance_*`, `stall_rate` (share of
cards that fired a stall rule in the runs the read model returns), `human_interventions` (human-review findings
plus cards in Human Review) and `review_rounds` (sum of the cards'); card rows carry the state block, the last
`## REPORT`/`## REVIEW` (author, age, kind), the open sweep finding (`sweep_rule`, `sweep_fired_at`,
`sweep_findings_open`), `recovery_success` and `runner_*`/`pr_url` when the state block records them. Columns the
source cannot fill yet stay null (`review_reason_mix`, `rework_by_tier`, `sweep_overhead_pct`).

**Hub fleet datasets (hub Pulse plan 4.5, HP05)**: with `hub.enabled`, `source.controlApi.path` may also be a hub
fleet read model `/api/fleet/<name>[?query]` (`fleet-health`, `fleet-spend`, `fleet-projects`; kind `rows`, manifests in
`docs/templates/datasets/fleet-*/`). A spoke render with such a path fails. The Pulse hub token needs `fleet:read`.
Fleet `hub/pulse-values.yaml` declares the three producers, and `docs/templates/hub-content/` is the hub content repo skeleton.

Enable on a spoke (fleet `spokes/<slug>/pulse-values.yaml`, next to the `pulse:` block; needs `pulse.enabled`,
`pulse.identity.enabled: true` and `pulse.config.datasetsBucket`):

```yaml
datasets:
  producers:
    - name: projects
      schedule: "7 * * * *"   # hourly, after the sweep
```

A tenant-defined dataset uses kind `rows` with an inline `pulse.dataset.v1` manifest and either
`source.controlApi.path` (`/api/tenants/<slug>/...`, read with the tenant token) or `source.http.url` (an
in-cluster JSON array or `{rows: [...]}`, no credential). The tenant declares its producers in
`<slug>-content/datasets/<name>.yaml` for review; the fleet values are the rendered truth.

### Tenant-declared dataset producers (`pulse.dataset-producer.v1`, Phase 6 / PRD Q14)

In Phase 6 (Spoke Build Lane PRD Question 14), a tenant content repository can declare spoke-safe
dataset producers directly under `datasets/<name>/producer.{json,yaml,yml}` or
`datasets/<name>.producer.json` against `schemas/pulse-dataset-producer.v1.json` without editing
fleet values:

- **Allowlisted kinds:** `static-csv`, `static-json`, `derived-query`, and `scheduled-export`.
  Arbitrary shell commands, inline credentials, path traversal (`..` or symlink escapes), and
  unapproved external URLs are rejected fail-closed (`additionalProperties: false`).
- **Audience and `publicSafe`:** `publicSafe` defaults to `false` and must not be `true` when
  `audience` restricts access (`scope: "groups"` with `groups` or `roles`).
- **Automatic column checks:** `check-dataset-producers.mjs` validates producer files, CSV/JSON
  headers/keys, manifest consistency, and `derived-query` dependency graphs (rejecting dangling or
  cyclic `fromDataset` references). `check-dashboards.mjs` automatically loads declared `columns`
  from every tenant-declared producer so dashboards querying a missing column fail CI hard.

Example `datasets/sales_summary/producer.json` (placeholder data only):

```json
{
  "schemaVersion": "pulse.dataset-producer.v1",
  "name": "sales_summary",
  "title": "Sales summary",
  "kind": "static-csv",
  "source": { "path": "datasets/sales_summary/data.csv" },
  "publicSafe": false,
  "audience": { "scope": "all_signed_in" },
  "columns": [
    { "name": "region", "type": "string", "nullable": false },
    { "name": "revenue", "type": "number", "nullable": false }
  ]
}
```

Validate producers and dashboards together in content-repo CI (using `example.com` or repo-relative
inputs only, e.g. `sales_summary`, `demo_metrics`):

```bash
node check-dataset-producers.mjs --root .
node check-dashboards.mjs --root .
```

Verify: `kubectl -n spoke-<slug> get cronjob dataset-producer-projects`, then after a run
`kubectl -n spoke-<slug> logs job/<name>` shows `{"msg":"published", ...}` (no token), the bucket holds
`datasets/projects/manifest.json` and one parquet per run, and Pulse answers
`POST /api/datasets/projects/query {"select":[{"col":"board"}],"limit":5}`. The dashboards `projects/overview`
and `projects/process-health` (plan C51, `pulse.dashboard.v2` documents in the content repo) read it.

## Spoke Pulse baseline checklist

Use this 10-point checklist when onboarding or auditing a spoke Pulse configuration (`charts/axle-spoke` baseline defaults, #2298):

1. **Trimmed spoke values:** start with `tenant.slug`, `tenant.hostname`, `pulse.enabled: true`, `pulse.hostname`, `pulse.config.realm`, and bucket names only; omit boilerplate flags.
2. **Baseline feature flags:** confirm `FEATURE_DASHBOARDS="true"`, `FEATURE_DASHBOARDS_V2="true"`, and `FEATURE_INTEGRATIONS="true"` render from chart defaults.
3. **Default-off safety flags:** confirm `FEATURE_PUBLIC_DASHBOARDS="false"` and `FEATURE_PAGEFORGE="false"` unless explicitly opted in.
4. **Workload identity:** confirm `pulse.identity.enabled` defaults to `true` (`PULSE_IDENTITY_MODE=metadata`); opt out explicitly only when no bucket access is configured.
5. **Auto `projects` dataset producer:** confirm `CronJob/dataset-producer-projects` renders when Pulse, Planka, and a datasets bucket are enabled (suppress with `datasets.defaultProjectsProducer: false`).
6. **Auto `websiteReview`:** confirm `FEATURE_WEBSITE_REVIEW="true"` renders automatically when the `site` module or `pulse.config.serviceUrls.site` is set (override explicitly with `websiteReview: false`).
7. **Derived link-outs:** confirm `<ID>_URL` entries derive from enabled modules and gateway channels (Mattermost/Teams fallback); use `pulse.config.serviceUrls` only for overrides.
8. **Hub `modules` shape:** on `pulse.profile: hub`, use the canonical map shape (`{fleet: true, spend: true, hub-admin: true}`); list form is deprecated and triggers an `axle.dev/deprecation` annotation on `ConfigMap/pulse-config`.
9. **Conformance check:** run `tools/migrate/lib/pulse_config_check.py spoke --modules <modules.yaml> --cm <pulse-config.json>` and confirm exit `0` (fails if any enabled module lacks its URL or any link-out names a disabled module).
10. **Runtime health:** verify `/api/healthz` (`200`), `/api/readyz` (`200`), and SSO redirect from `/` to `/auth/signin`.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Pod `CrashLoopBackOff`, log `pulse config invalid: ...` | a ConfigMap value fails `pulse-config.json` | fix `pulse-values.yaml`; the message names the key |
| `/api/readyz` 503 `PULSE_OIDC_CLIENT_SECRET absent` | `pulse-secrets` not synced | `kubectl -n spoke-<slug> describe externalsecret pulse-secrets`; check the Secret Manager name and the tenant SecretStore |
| Dashboards list 503 `tenant identity not configured` | `pulse.identity.enabled: false` | flip it on in `pulse-values.yaml` (mode `metadata`) |
| Dashboards list 500 with a metadata / `169.254.169.254` timeout | metadata egress rule missing (chart older than the metadata mode, or a policy that dropped it) | `kubectl -n spoke-<slug> get netpol pulse -o yaml` must show the `169.254.169.254/32` egress; check the chart pin |
| Metadata answers a node or `default` identity, or 403 `Permission ... denied` on the bucket | Workload Identity binding for `spoke-<slug>/pulse` missing, or the SA annotation absent | Terraform identities `standard_bindings` (needs apply); `kubectl -n spoke-<slug> get sa pulse -o yaml` |
| Dashboards page: `sts exchange: 403` or `impersonation: 403` (`mode: projected-token`) | Workload Identity binding for `spoke-<slug>/pulse` missing | Terraform identities `standard_bindings` (needs apply) |
| Argo sync `Missing`, `deployments.apps "pulse" is forbidden ... projected serviceAccountToken volumes require ... needs-k8s-api` | `mode: projected-token` before the admission policy admits it | use `mode: metadata` (default) |
| Dashboards list empty although objects exist | documents fail validation | pod log `[dashboards] skipping <object>: ...`; fix the document in the content repo |
| `[dashboards] skipping ...: pulse.dashboard.v2 documents need featureFlags.dashboardsV2` | a v2 document is in the bucket but the spoke has not enabled documents | set `featureFlags.dashboardsV2: true` in `pulse-values.yaml` (needs `dashboards: true`) |
| A v1 grid shows "Preview as a document" but the preview says "Data unavailable" for a block | the block's dataset query failed or the dataset is missing; the rest of the page still renders | the message names the dataset; check `gs://<tenant>-datasets/datasets/<name>/manifest.json` and the query columns |
| Kiosk panel 404 | bundle not published or `current` missing | content CI run on `main`; `gcloud storage ls gs://.../kiosk/<bundleId>*` |
| Producer Job fails `source ... answered 503` | the Control API sweep is not configured for the tenant (`SWEEP_TENANTS`) | hub values; the read model exists only for swept tenants |
| Producer Job fails `source ... answered 401/403` | `pulse-secrets/CONTROL_API_TOKEN` stale or not the tenant's | `kubectl -n spoke-<slug> describe externalsecret pulse-secrets`; the token is the same one Pulse uses |
| Producer Job fails `metadata server answered ...` or `gcs upload ... 403` | WI binding for `spoke-<slug>/pulse` missing, or `pulse.identity.enabled: false` | Terraform identities `standard_bindings`; the Pulse rows above apply |
| Producer Job fails `dataset version already exists` | two runs within the same second, or a manual re-run of a version | nothing to do; the next schedule publishes a new version (immutable objects are the contract) |
| Chart render fails `datasets.producers run as ServiceAccount/pulse ...` | `pulse.enabled: false` on that spoke | enable Pulse or set `datasets.serviceAccountName` to a KSA with its own binding |
| Argo `spoke-canary` operation `Running` for minutes with `ComparisonError ... Additional property ... not allowed`, `Retrying attempt #n` | the fleet commit bumped `chartVersion` and added values the old chart's schema rejects; the first auto-sync pinned the old chart and retries with it | wait for the retries to exhaust, or terminate the operation (`kubectl -n argocd patch application spoke-canary --type json -p '[{"op":"remove","path":"/operation"}]'`); next time land the chart pin one commit before the new values |
| Edge 503 `unconditional drop overload` for ~2 min after a Pulse rollout | the new pod's NEG endpoint is not yet attached to the backend service | wait; `kubectl -n spoke-<slug> get pod -l axle.dev/component=pulse -o yaml` shows the `load-balancer-neg-ready` condition |
| Sign-in loop / `iss` error | discovery not proxied | `/api/auth/discovery` must return the realm document with `authorization_response_iss_parameter_supported: false` |
| LB 502 on the hostname | `HealthCheckPolicy` missing or `/api/healthz` failing | `kubectl -n spoke-<slug> get healthcheckpolicy pulse`; pod logs |
