# Open WebUI schema migration

Open WebUI owns its schema through alembic (`open_webui/migrations`, plus the
legacy peewee migrations for pre-alembic installs) and applies it at process
start, inside `open_webui.main` import. There is no separate migration
command in the image, so this module has **no migration hook**
(`module.yaml` `lifecycle.upgrade.migration.kind: none`); the Sync-wave
backup (wave -3) still runs before the rollout, and the Deployment uses
`strategy: Recreate` so exactly one process migrates. The startup probe
(`/health`, up to 5 minutes) covers the migration time on a fresh database.

Migrations are forward-only (`migrationsReversible: false`): a rollback to
the previous chart version therefore restores the pre-upgrade backup when the
migration touched the schema (`restore.fromObject`, `migrations/restore.sh`).

Versioning: the migration set is the Open WebUI image digest pinned in
`chart/values.yaml` (`image`), recorded in `module.yaml` `spec.images`.
Upgrades beyond a patch version need hub admin approval per M5; check the
upstream release notes for environment variable renames before bumping
(`OAUTH_*`, `OPENAI_API_*`, `ENABLE_*`).
