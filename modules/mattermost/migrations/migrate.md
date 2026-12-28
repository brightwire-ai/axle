# Mattermost schema migration

Mattermost owns its schema (morph migrations under `server/channels/db/migrations`)
and applies pending migrations when the server starts, before it listens. There
is a `mattermost db migrate` CLI in the image, but it needs the same
configuration as the server and offers nothing the start-up path does not, so
this module has **no migration hook** (`module.yaml`
`lifecycle.upgrade.migration.kind: none`). The Sync-wave backup (wave -3) still
runs before the rollout, and the Deployment uses `strategy: Recreate` so exactly
one server migrates; the startup probe (`/api/v4/system/ping`, up to 5 minutes)
covers the migration time.

Migrations are forward-only (`migrationsReversible: false`): Mattermost does not
support running an older server against a migrated database, so a rollback to
the previous chart version restores the pre-upgrade backup
(`restore.fromObject`, `migrations/restore.sh`) in the same sync.

The server configuration store is the database as well (`MM_CONFIG` = the DSN),
so the dump also carries the configuration; every `MM_*` environment variable
in the chart overrides the stored value at start, which keeps the environment
the configuration of record.

Versioning: the migration set is the Mattermost image digest pinned in
`chart/values.yaml` (`image`), recorded in `module.yaml` `spec.images`.
Upgrades beyond a patch version need hub admin approval per M5; read the
upstream "important upgrade notes" for the target version first.

## Mattermost 12.x upgrade plan (11.11.x hold)

The module currently holds on the `11.11.x` line (`11.11.6` patch bump; no DB
schema changes from `11.11.5`) rather
than jumping directly to `12.x`:

1. **Decision (`11.11.x` hold):** Patch bumps within `11.11.x` keep the same
   major server line while `12.x` (`v12.1.1+`) requires hub admin approval (M5)
   and validation against the upstream `12.x` important upgrade notes,
   PostgreSQL minimum version, and OIDC/MFA behavior under the active edition.
2. **Pre-upgrade gates before moving to `12.x`:**
   - Review upstream Mattermost `12.x` release/upgrade notes and verify all
     `MM_*` chart environment variables remain valid.
   - Verify the target multi-arch manifest-list digest in both `module.yaml`
     (`spec.images`) and `chart/values.yaml` (`image`), matching the edition
     line selected on `main`.
   - Test startup migration on a non-production spoke snapshot first; the chart
     runs the Sync-wave `-3` backup hook before rollout, deploys with
     `strategy: Recreate` so a single pod runs morph migrations, and gates
     readiness on `/api/v4/system/ping`.
3. **Rollback:** Because `migrationsReversible: false`, reverting `12.x -> 11.11.x`
   must pair the fleet pin revert with restoring the pre-upgrade Sync-wave
   backup via `restore.fromObject` (`migrations/restore.sh`).
