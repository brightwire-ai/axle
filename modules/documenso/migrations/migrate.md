# Documenso schema migration

Documenso owns its schema through Prisma (`packages/prisma/migrations`, 163 migrations in
v2.16.0). The image's start script (`/app/apps/remix/start.sh`) runs
`npx prisma migrate deploy` and only then starts the server, so this module has **no
migration hook** (`module.yaml` `lifecycle.upgrade.migration.kind: none`). The Sync-wave
backup (wave -3) still runs before the rollout, and the Deployment uses `strategy: Recreate`
with one replica so exactly one process migrates. The startup probe (`/api/health`, up to
5 minutes) covers the migration time; a fresh database needs about a minute.

Migrations are forward-only (`migrationsReversible: false`). A rollback to the previous chart
version therefore restores the pre-upgrade backup when the new image migrated the schema
(`restore.fromObject`, `migrations/restore.sh`).

**A restored dump must not be newer than the image.** Prisma applies the migrations missing
from `_prisma_migrations` and cannot undo newer ones; a dump from a newer Documenso leaves
columns the older server does not know. Before a restore compare the dump's latest
`_prisma_migrations.migration_name` with the image (the restore hook logs it; locally
`tools/migrate/documenso-dry-run.sh` prints it) and bump the image first when the dump is
newer. The Brightwire legacy instance ran `documenso/documenso:v2.16.0`, the image pinned
here; its dump of 2026-09-21 ends at `20260622120000_add_recipient_reminder_count` and the
server reports "No pending migrations to apply" on it.

Extensions: the schema uses `pg_trgm` and `pgcrypto`. Both are trusted extensions, so the
module role creates them as the database owner (the restore hook's `DROP SCHEMA public
CASCADE` removes them and the dump re-creates them); no superuser step is needed.

Versioning: the migration set is the Documenso image digest pinned in `chart/values.yaml`
(`image`), recorded in `module.yaml` `spec.images`. Upgrades beyond a patch version need hub
admin approval per M5; check the upstream release notes for environment variable renames
(`NEXT_PRIVATE_*`, `NEXT_PUBLIC_*`) and for changes to the signing transport before bumping.
