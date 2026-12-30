# Twenty staged upgrade plan (`v2.15.0` -> `v2.73.0`)

`modules/twenty` now pins `v2.73.0`. The previous staged target (`v2.69.0`)
predates fixes released in `v2.73.0`. `v2.73.0` is the earliest upstream
release that includes fixes for published upstream security advisories
`CVE-2026-161340` (fixed in `2.38.0`) and `GHSA-gww5-8x39-v3mr` (fixed in
`2.73.0`); see https://github.com/twentyhq/twenty/security/advisories.

Fresh installs go straight to `v2.73.0`. While `yarn command:prod upgrade`
supports direct cross-version upgrades since `v1.23`, executing 58 minor
versions of instance and workspace upgrade steps in a single rollout
concentrates risk in one migration window and makes regression isolation
difficult. Existing spokes still on `v2.15.0` must follow the staged six-hop
path below and its per-stage gates; `migrations/migrate.sh` enforces these
stage boundaries before running `yarn command:prod upgrade`. Upgrading requires
hub admin approval per M5 and canary spoke validation at each hop.

## Verified stage sequence

All digests below are verified multi-arch OCI index digests (`linux/amd64` and
`linux/arm64`) from `docker.io/twentycrm/twenty` (re-verified against the
registry).

| Stage | Target tag | Delta | Verified multi-arch digest (`docker.io/twentycrm/twenty`) |
|---|---|---:|---|
| 0 (baseline) | `v2.15.0` | — | `sha256:0f4ff7617ca3dbf17b10f566bbcf5b1b3c6dffd409e6da6d7ba0493d1583f330` |
| 1 | `v2.24.0` | +9 | `sha256:333b6e3d06904293b3bdad9f4a5eb1489fa8719d886b3e6811aff1d0b85b860c` |
| 2 | `v2.35.0` | +11 | `sha256:a8ab7d34ac102a3c75d4538f917b57ab3f3f853a2afcdf01b4e6fcb7dec2cd6f` |
| 3 | `v2.45.0` | +10 | `sha256:81b6444c146fc39aec5e8de6ff6f996c78714910abf117f129ba78c925690dfd` |
| 4 | `v2.55.0` | +10 | `sha256:5afac62daadedf25525fda6cb1c8df865272a14c87a658bf3df8f03fe30f9946` |
| 5 | `v2.69.0` | +14 | `sha256:c90d0d7ac9fab266f7bbc5c21a640decf6caa75716433ec60fab7195619aa1ad` |
| 6 (target) | `v2.73.0` | +4 | `sha256:89299bb3ae657a1569d8dff5845ebb2955086e9746d3352805b611ca5d6a22ed` |

Stage 1 stops at `v2.24.0` rather than `v2.25.0` because `v2.15.0` -> `v2.25.0`
fails reproducibly in upstream's `AddMessageCampaignStatFieldsCommand`
(`Field metadata not found`); that code remains in upstream through `v2.30.0`
and is fixed from `v2.31.0`, so hopping `v2.24.0` -> `v2.35.0` avoids it. This
six-hop chain passed end to end locally on one small workspace against real
upstream images, and still requires canary spoke validation before broader
rollout.

## Per-stage execution and verification gate

Because the chart default is now `v2.73.0`, walk existing `v2.15.0` spokes
through Stages 1–6 using a per-spoke `values.image` override in
`spokes/<slug>/modules.yaml`. `charts/axle-argocd-bootstrap/templates/applicationset-spoke-modules.yaml`
merges each entry's `values` over the spoke values and chart defaults,
`modules/twenty/chart/values.schema.json` leaves `image` open,
`module.requireDigest` accepts any `@sha256:<64 hex>` digest, and fleet CI
guards (`fleet-template/ci/pins_consistent.py` and
`fleet-template/ci/twenty_auth_guard.py`) permit a digest-pinned
`docker.io/twentycrm/twenty@sha256:...` override. The migration and verification
hooks read `APP_VERSION` from the image itself, so each overridden stage runs
the matching version check automatically.

`migrations/migrate.sh` enforces the intermediate stage boundaries
(`2.24.0`, `2.35.0`, `2.45.0`, `2.55.0`, `2.69.0`) automatically after the
downgrade check and before `yarn command:prod upgrade`:

- On an existing database (`core` schema present) whose pre-upgrade
  `upgrade:status` Summary is not already `Up to date`, the hook exits `1` if
  any boundary lies strictly between the highest `Inferred version:` (across
  the instance and provisioned workspaces) and the image `APP_VERSION`. The
  error names both versions, the next allowed stage, and the digest table in
  this plan (and for `2.24.0`, notes that no completion marker was found and
  that running the `v2.24.0` stage records it).
- **Highest inferred version and database completion marker:** One inferred
  version can lag the stage just completed (for example, after a complete
  `v2.24.0` hop, `v2.35.0` can report the instance at an earlier minor while
  the workspace reports `2.24.0`), so checking the lowest inferred version
  would falsely refuse a valid hop. On a zero-workspace database there is no
  workspace row to raise the highest inferred version. To handle that without
  weakening version checks, `migrations/migrate.sh` records each completed
  upgrade in the Twenty database itself, in table
  `axle_migrate.completed_stage (version text primary key CHECK (version ~
  '^[0-9]+[.][0-9]+[.][0-9]+$'), completed_at timestamptz not null default
  now())`:
  - **Write:** only after the post-upgrade `upgrade:status` output passes both
    inferred-version validation and its `Summary` `Up to date` assertion, the
    hook idempotently creates the `axle_migrate` schema and `completed_stage`
    table and inserts the validated plain `X.Y.Z` image version (`ON CONFLICT
    (version) DO NOTHING`) using `psql -v ON_ERROR_STOP=1` so any write failure
    fails the hook.
  - **Read:** only when the `2.24.0` boundary would otherwise be refused
    (`db_max < 2.24.0 < image`). The hook checks existence first with
    `to_regclass('axle_migrate.completed_stage')` so a missing table means no
    marker, then verifies every row in the table has a plain `X.Y.Z` version;
    any non-`X.Y.Z` marker row or `psql` error fails closed.
  - **Rule:** the `2.24.0` boundary counts as reached only if `db_max >=
    2.24.0` or a marker row for exact version `2.24.0` exists (logged when
    used). All other boundaries (`2.35.0`, `2.45.0`, `2.55.0`, `2.69.0`) keep
    comparing `db_max` only. Trade-off: a lagging workspace does not hold the
    staged-upgrade guard back, and the guard does not replace the per-stage
    `Up to date` gate (the post-upgrade `upgrade:status` check still requires
    the instance and every workspace to be `Up to date`).
  - **Why the marker lives in the database:** storing it in a dedicated schema
    inside the Twenty database needs no Kubernetes RBAC (the migrate hook runs
    with `automountServiceAccountToken: false` and has no ServiceAccount
    token), uses the same database role that already creates Twenty's schemas,
    travels with the database across `migrations/backup.sh` and
    `migrations/restore.sh` (see
    [Marker lifecycle across backup and restore](#marker-lifecycle-across-backup-and-restore)),
    and stays out of the `public`-schema table counts logged by `backup.sh` and
    `restore.sh`.
- Fresh databases (`core` schema absent) and re-syncs where the pre-upgrade
  Summary is already `Up to date` are exempt from the staged-upgrade guard;
  each documented single hop and upgrades beyond `v2.73.0` that cross no
  boundary pass it cleanly.
- **Strict `X.Y.Z` release versions only:** `migrations/migrate.sh` accepts
  only plain `X.Y.Z` release versions for the image (`APP_VERSION`, optional
  leading `v`, checked before any database work), pre-upgrade and post-upgrade
  `Inferred version:` values (optional leading `v`, with literal `unknown`
  ignored), and `axle_migrate.completed_stage` marker rows (enforced on write
  with a `CHECK` constraint and on read across every row in the table). Any
  prerelease, build-suffixed, or other non-`X.Y.Z` version fails closed.
- **No bypass:** There is no bypass for the staged-upgrade guard (no chart
  value, environment variable, or CLI flag; `migrations/migrate.sh` rejects any
  argument with a non-zero exit). The only way past a stage boundary is to run
  the real stage image.

### Marker lifecycle across backup and restore

Completion markers live in `axle_migrate.completed_stage` inside the module
database, so their state stays coupled to the schema snapshot being backed up
or restored:

- **Backup (`migrations/backup.sh`):** runs `pg_dump` over the whole database.
  A pre-stage backup taken before `v2.24.0` contains no `axle_migrate` schema
  or completion markers; a backup taken after a completed `v2.24.0` (or later)
  stage includes `axle_migrate.completed_stage` and its recorded rows.
- **Restore (`migrations/restore.sh`):** explicitly runs
  `DROP SCHEMA IF EXISTS axle_migrate CASCADE;` before its generic non-system
  schema drop so stale completion markers from a later stage never survive a
  restore, then replays the backup dump into the database.
- **Restoring a pre-`v2.24.0` backup:** removes `axle_migrate` completely and
  does not recreate it, so a subsequent `v2.35.0` (or later) migrate hook fails
  closed naming `v2.24.0` until the real `v2.24.0` stage runs again.
- **Restoring a post-`v2.24.0` backup:** replays `axle_migrate.completed_stage`
  from the dump alongside the migrated schema, bringing the `2.24.0` completion
  marker back so advancing to `v2.35.0` succeeds via the marker.

Repeat these steps sequentially for Stages 1 through 6; never skip a stage gate
on a spoke tenant that has not completed the prior stage's workspace commands:

1. **Pin one stage per fleet change via `values.image`:**
   - In the same fleet change that adopts the new `module-twenty` chart version,
     set `values.image` on that spoke's `twenty` entry in
     `spokes/<slug>/modules.yaml` to the Stage 1 digest
     (`docker.io/twentycrm/twenty@sha256:333b6e3d06904293b3bdad9f4a5eb1489fa8719d886b3e6811aff1d0b85b860c`).
   - Advance `values.image` one stage per fleet change through Stage 5.
   - For Stage 6 (`v2.73.0`), remove the `values.image` override so the spoke
     uses the chart default.
2. **Canary first with pre-upgrade backup:** Deploy to the canary spoke so the
   Sync wave `-3` hook (`migrations/backup.sh`) snapshots the database before
   any schema change runs.
3. **Migrate hook (`migrations/migrate.sh`, Sync wave `-1`):** Verify the hook
   passes under `set -eu`:
   - `yarn command:prod upgrade:status` confirms no inferred database version
     exceeds `APP_VERSION` (downgrade guard) and no stage boundary lies
     strictly between the highest inferred database version and `APP_VERSION`
     (staged-upgrade guard).
   - `yarn command:prod upgrade` runs instance and per-workspace upgrade
     commands up to `APP_VERSION`, flanked by `yarn command:prod cache:flush`.
   - Post-upgrade `upgrade:status` Summary reports `Instance: Up to date` and
     no `behind` or `failed` workspaces, after which the hook records
     `APP_VERSION` in `axle_migrate.completed_stage`.
4. **PostSync verification (`verify/verify-schema.sh` and `verify/verify.sh`):**
   Wait for server/worker pods (which run with `DISABLE_DB_MIGRATIONS=true`) to
   become healthy and confirm `verify-schema.sh` logs `PASS instance and
   workspaces up to date` before rolling out other spokes or starting the next
   stage.

## Pre-upgrade checks and upstream changes

Verified against upstream sources at `twenty/v2.73.0` and upstream release
notes:

- **PostgreSQL version:** `v2.34+` requires PostgreSQL 15 or newer (Axle's
  Terraform defaults provision PostgreSQL 16).
- **Chart environment variables, scripts, and runtime:** Every environment
  variable rendered by the chart still exists in `v2.73.0`, except
  `IS_SIGN_UP_DISABLED`, which upstream did not read in `v2.15.0` either
  (pre-existing; left unchanged). In single-workspace mode
  (`IS_MULTIWORKSPACE_ENABLED=false`), upstream disables new sign-ups after the
  first workspace. The `yarn` scripts (`database:init:prod`, `command:prod`,
  `worker:prod`), `psql`, `APP_VERSION`, `/healthz`, and the `upgrade:status`
  output format parsed by the hooks are unchanged. The upstream image base moved
  from Node 24 to Node 26.15.
- **Database pause and hook deadline:** Since `v2.73`, `yarn command:prod upgrade`
  can pause while PostgreSQL is under pressure (up to 10 minutes per wait).
  `hooks.activeDeadlineSeconds` defaults to `1500`; raise it for large
  databases. Upstream's own entrypoint passes `--disable-database-pause`
  and flushes only the `engine:workspace,engine:core-entity` cache namespaces.
  `migrations/migrate.sh` stays POSIX `sh` and avoids `v2.73`-only CLI flags so
  the same script (including the enforced staged-upgrade guard) continues to
  work with the older intermediate images.
- **Secrets:** Keep the same `APP_SECRET` and `ENCRYPTION_KEY` values across the
  upgrade.
- **Upstream API and behavior changes:**
  - `v2.30`: GraphQL metadata API moved off `nestjs-query`.
  - `v2.34`: REST restore moved from `/rest/restore/<object>` to
    `/rest/<object>/restore`.
  - `v2.48`: IMAP/SMTP TLS certificates are verified by default.
  - `v2.51`: Rich text is migrated to TipTap by an upgrade command in the
    upgrade sequence; the `blocknote` sub-field is deprecated in favor of
    `markdown` or `tiptap`.
  - `v2.53`: Upgraded to `@azure/msal-node` 7 — verify Microsoft sign-in and
    token refresh after upgrading. `isCustom` was removed from several metadata
    objects.
  - `v2.55`: Creating or editing webhooks requires a `roleId` and the `ROLES`
    permission.
  - `v2.58`–`v2.63`: Legacy workspace `workflow` and `workflowVersion` objects
    were removed and `NOT_STARTED` workflow runs were converted to `ENQUEUED`.
    Check any custom integrations, webhooks, or workflows before upgrading.
- **`services/mcp/crm`:** Uses the REST API and `bodyV2.markdown`; its
  `/open-api/core` schema introspection skips both `/restore/<object>` and
  `/<object>/restore` helper paths.
- **`tools/migrate/twenty-workspace-rows.sh`:** Explicit opt-in logical row
  merge tool for allowlisted Twenty workspace business tables (`company`,
  `person`, `opportunity`, `task`, `taskTarget`, plus optional `note` and
  `noteTarget`) written against older schemas. Use it only between databases
  on the same Twenty version and run its default dry-run apply before passing
  `--yes`.

## Rollback

Schema migrations are forward-only (`migrationsReversible: false`). Simply
reverting `values.image` (or the chart pin) to the prior stage will fail in
`migrations/migrate.sh` because the version guard rejects an inferred database
version newer than `APP_VERSION`.

To roll back a failed stage, revert `values.image` / the chart pin to the
previous known good stage **and** restore that stage's pre-upgrade Sync-wave
backup via `restore.fromObject` (`migrations/restore.sh`) in the same sync.
`migrations/restore.sh` explicitly drops `axle_migrate` before replaying the
dump so stale completion markers from the failed or later stage do not survive
the rollback, while restoring any markers that were present in the backup.
