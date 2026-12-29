# Twenty schema migration

Twenty's image entrypoint (`entrypoint.sh`) runs `yarn database:init:prod` when
the `core` schema is missing, then `yarn command:prod upgrade` (instance and
workspace upgrade commands for every version up to the image's `APP_VERSION`)
between two cache flushes. It turns every failure into a warning and still
prints "Successfully migrated DB!".

The module's Sync hook (`chart/templates/hook-migrate.yaml`, wave -1, the new
image) therefore runs `migrate.sh` instead of the entrypoint: the same sequence
under `set -e`, plus

1. a **downgrade guard**: `yarn command:prod upgrade:status` reports which
   Twenty last migrated the database ("Inferred version"); when the highest
   inferred version is newer than the image, the hook fails before touching
   anything. Twenty cannot downgrade a schema, so a restored dump from a newer
   Twenty (tenant-c and tenant-d, v2.15.0 dumps under a v2.12.0 image,
   2026-09-21) needs an image pin >= the dump's version, not an upgrade run;
2. a **staged-upgrade guard**: on an existing database (`core` schema present)
   whose pre-upgrade `upgrade:status` Summary is not already "Up to date", the
   hook fails with exit `1` before `yarn command:prod upgrade` if any
   documented stage boundary (`2.24.0`, `2.35.0`, `2.45.0`, `2.55.0`, `2.69.0`)
   lies strictly between the highest inferred database version and `APP_VERSION`.
   The highest inferred version is used because one inferred version can lag
   the stage just completed (for example, after a `v2.24.0` hop, `v2.35.0`
   reports the instance as `2.23.0` and the workspace as `2.24.0`). For the
   `2.24.0` boundary only, the skip check also applies a `2.23.0` floor so a
   zero-workspace database that completed `v2.24.0` (reported by `v2.35.0` as
   `2.23.0` only) can advance to `v2.35.0`. Trade-off: a lagging workspace does
   not hold the guard back, and the guard does not replace the per-stage "Up to
   date" gate (the post-upgrade assertion still requires the instance and every
   workspace to be up to date).
   Fresh databases and up-to-date re-syncs are exempt from the staged-upgrade
   guard; documented single hops and upgrades beyond `v2.73.0` crossing no
   boundary pass it without an override. Setting
   `migrate.allowStageSkip: true` (rendered as `MIGRATE_ALLOW_STAGE_SKIP="true"`
   only on the migrate hook container) explicitly opts out and logs a warning
   when bypassing a stage boundary; it never bypasses the downgrade guard;
3. an **assertion** afterwards: the instance and every workspace must report
   "Up to date" (`upgrade:status` Summary). The PostSync `-verify-schema` hook
   repeats that assertion after the rollout (`verify/verify-schema.sh`).

`yarn database:migrate:prod` (`run-instance-commands`) is not called on an
existing database: `upgrade` runs the same instance commands inside its
sequence, and `run-instance-commands` refuses the cross-version jumps that
`upgrade` supports (v1.23+; every workspace must have completed the previous
version first). The server and worker Deployments set
`DISABLE_DB_MIGRATIONS=true` and never migrate on pod start.

Migrations are forward-only (`migrationsReversible: false`): rollback to the
previous chart version restores the wave -3 backup, and the guard then refuses
the older image until the restore has run. Since v1.23 Twenty supports
cross-version upgrades, so a pin can move several minors at once (hub admin
approval per M5; canary first).

Versioning: the migration set is the Twenty image digest pinned in
`chart/values.yaml` (`image`), recorded in `module.yaml` `spec.images`
(`v2.73.0` = `sha256:89299bb3...`).

For jumping from `v2.15.0` to `v2.73.0`, `migrate.sh` enforces the multi-hop
sequence in
[`staged-upgrade-v2.15-to-v2.73.md`](staged-upgrade-v2.15-to-v2.73.md) unless
`migrate.allowStageSkip: true` is explicitly set.
