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
   the stage just completed (for example, after a `v2.24.0` hop, `v2.35.0` can
   report the instance at an earlier minor while the workspace reports
   `2.24.0`). On a zero-workspace database there is no workspace row to raise
   the highest inferred version, so the `2.24.0` boundary counts as reached
   only when `db_max >= 2.24.0` or a completion marker row for exact version
   `2.24.0` exists in `axle_migrate.completed_stage` (queried only when
   `2.24.0` would otherwise be refused, checking existence with `to_regclass`
   first so a missing table means no marker while any non-`X.Y.Z` marker row
   or `psql` error fails closed; using the marker is logged). All other boundaries compare `db_max`
   only. Trade-off: a lagging workspace does not hold the guard back, and the
   guard does not replace the per-stage "Up to date" gate (the post-upgrade
   assertion still requires the instance and every workspace to be up to date).
   Fresh databases and up-to-date re-syncs are exempt from the staged-upgrade
   guard; documented single hops and upgrades beyond `v2.73.0` crossing no
   boundary pass it cleanly. There is no bypass (no chart value, environment
   variable, or CLI flag; `migrate.sh` rejects any argument with a non-zero
   exit): the only way past a stage boundary is to run the real stage image
   (see [`staged-upgrade-v2.15-to-v2.73.md`](staged-upgrade-v2.15-to-v2.73.md));
3. an **assertion and completion marker** afterwards: the instance and every
   workspace must report "Up to date" (`upgrade:status` Summary). Only after
   that assertion succeeds does the hook idempotently create
   `axle_migrate.completed_stage (version text primary key CHECK (version ~
   '^[0-9]+[.][0-9]+[.][0-9]+$'), completed_at timestamptz not null default
   now())` and record the validated `X.Y.Z` image version (`ON CONFLICT
   (version) DO NOTHING`) with `psql -v ON_ERROR_STOP=1` so a write failure
   fails the hook. Storing the marker in a dedicated schema
   inside the Twenty database needs no Kubernetes RBAC (the hook sets
   `automountServiceAccountToken: false` and has no ServiceAccount token), uses
   the same database role that already creates Twenty's schemas, is included in
   `backup.sh`'s `pg_dump` and explicitly dropped (`DROP SCHEMA IF EXISTS
   axle_migrate CASCADE;`) before restore and replayed from the dump by
   `restore.sh`, and stays out of `public`-schema table counts. The PostSync
   `-verify-schema` hook repeats the `upgrade:status` assertion after the
   rollout (`verify/verify-schema.sh`).

If either pre-upgrade or post-upgrade `yarn command:prod upgrade:status` exits
non-zero, the hook prints the tail of its output with the exit code and fails
before running `upgrade` or recording a completion marker.

Only plain `X.Y.Z` release versions are accepted everywhere; prerelease,
build-suffixed, or any other non-`X.Y.Z` versions fail closed:

- **Image (`APP_VERSION`):** must be plain `X.Y.Z` (optional leading `v`),
  validated before any database work.
- **Inferred versions (`upgrade:status`):** every `Inferred version:` value in
  both pre-upgrade and post-upgrade output must be plain `X.Y.Z` (optional
  leading `v`) or the literal `unknown` (ignored as before). Any other value
  exits `1` naming the offending value before downgrade checks, stage checks,
  or marker writes; a prerelease value is never silently dropped alongside a
  valid version.
- **Completion markers (`axle_migrate.completed_stage`):** validated as plain
  `X.Y.Z` on write (and enforced by a table `CHECK` constraint) and on read
  (if the table contains any row whose `version` is not plain `X.Y.Z`, reading
  markers fails closed).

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

For upgrading from `v2.15.0` to `v2.73.0`, `migrate.sh` enforces the multi-hop
sequence in
[`staged-upgrade-v2.15-to-v2.73.md`](staged-upgrade-v2.15-to-v2.73.md).
