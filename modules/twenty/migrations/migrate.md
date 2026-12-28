# Twenty schema migration

Twenty's image entrypoint (`entrypoint.sh`) runs `yarn database:init:prod` when
the `core` schema is missing, then `yarn command:prod upgrade` (instance and
workspace upgrade commands for every version up to the image's `APP_VERSION`)
between two cache flushes. It turns every failure into a warning and still
prints "Successfully migrated DB!".

The module's Sync hook (`chart/templates/hook-migrate.yaml`, wave -1, the new
image) therefore runs `migrate.sh` instead of the entrypoint: the same sequence
under `set -e`, plus

1. a **version guard**: `yarn command:prod upgrade:status` reports which Twenty
   last migrated the database ("Inferred version"); when it is newer than the
   image the hook fails before touching anything. Twenty cannot downgrade a
   schema, so a restored dump from a newer Twenty (tenant-c and
   tenant-d, v2.15.0 dumps under a v2.12.0 image, 2026-09-21) needs an
   image pin >= the dump's version, not an upgrade run;
2. an **assertion** afterwards: the instance and every workspace must report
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
(`v2.15.0` = `sha256:0f4ff761...`, the legacy production digest).

For jumping from `v2.15.0` to `v2.69.0`, see the multi-hop sequence in
[`staged-upgrade-v2.15-to-v2.69.md`](staged-upgrade-v2.15-to-v2.69.md).
