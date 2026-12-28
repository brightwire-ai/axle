# Planka schema migration

Planka owns its schema through knex migrations and seeds (`server/db/init.js`,
the same step its `start.sh` runs before `node app.js`). The module's Sync
hook (`chart/templates/hook-migrate.yaml`) runs exactly that command with the
new image in sync wave -1, so the schema is migrated once, before the rollout,
instead of on every pod start; the Deployment itself skips nothing (Planka's
start script re-runs init idempotently, which is a no-op on an up-to-date
schema).

Migrations are forward-only (`migrationsReversible: false` in `module.yaml`):
a rollback to the previous chart version therefore restores the PreSync
backup when the migration touched the schema. Upgrades beyond a patch version
need hub admin approval per M5.

Versioning: the migration set is the Planka image digest pinned in
`chart/values.yaml` (`image`), recorded in `module.yaml` `spec.images`.
