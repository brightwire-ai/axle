# Twenty staged upgrade plan (`v2.15.0` -> `v2.69.0`)

`modules/twenty` currently pins `v2.15.0`, which is 54 minor versions behind the
`v2.69.0` baseline (#1681). While `yarn command:prod upgrade` supports
cross-version jumps since v1.23, executing 54 minor versions of instance and
workspace upgrade steps in a single rollout concentrates risk in one migration
transaction window and makes regression isolation difficult.

This document defines a staged five-hop path using verified multi-arch OCI
manifest-list digests from `docker.io/twentycrm/twenty`. Upgrading requires hub
admin approval per M5 and canary spoke validation at each hop.

## Verified stage sequence

| Stage | Target tag | Delta | Verified multi-arch digest (`docker.io/twentycrm/twenty`) |
|---|---|---:|---|
| 0 (baseline) | `v2.15.0` | — | `sha256:0f4ff7617ca3dbf17b10f566bbcf5b1b3c6dffd409e6da6d7ba0493d1583f330` |
| 1 | `v2.25.0` | +10 | `sha256:fbf7ae3d787cfc250c919b8b677ebec5fcf459658a95c85b26d06e2c4785d92d` |
| 2 | `v2.35.0` | +10 | `sha256:a8ab7d34ac102a3c75d4538f917b57ab3f3f853a2afcdf01b4e6fcb7dec2cd6f` |
| 3 | `v2.45.0` | +10 | `sha256:81b6444c146fc39aec5e8de6ff6f996c78714910abf117f129ba78c925690dfd` |
| 4 | `v2.55.0` | +10 | `sha256:5afac62daadedf25525fda6cb1c8df865272a14c87a658bf3df8f03fe30f9946` |
| 5 (target) | `v2.69.0` | +14 | `sha256:c90d0d7ac9fab266f7bbc5c21a640decf6caa75716433ec60fab7195619aa1ad` |

## Per-stage execution and verification gate

Repeat these steps sequentially for Stages 1 through 5; never skip a stage gate
on a spoke tenant that has not completed the prior stage's workspace commands:

1. **Pin one stage at a time:** Update `modules/twenty/module.yaml`
   (`spec.images`), `modules/twenty/chart/values.yaml` (`image`), and
   `modules/twenty/chart/Chart.yaml` (`appVersion`), then run
   `bash modules/twenty/chart/tests/run.sh` and `make lint`.
2. **Canary first with pre-upgrade backup:** Deploy to the canary spoke so the
   Sync wave `-3` hook (`migrations/backup.sh`) snapshots the database before
   any schema change runs.
3. **Migrate hook (`migrations/migrate.sh`, Sync wave `-1`):** Verify the hook
   passes under `set -eu`:
   - `yarn command:prod upgrade:status` confirms `Inferred version:` <= target
     `APP_VERSION`.
   - `yarn command:prod upgrade` runs instance and per-workspace upgrade
     commands up to `APP_VERSION`, flanked by `yarn command:prod cache:flush`.
   - Post-upgrade `upgrade:status` Summary reports `Instance: Up to date` and
     no `behind` or `failed` workspaces.
4. **PostSync verification (`verify/verify-schema.sh` and `verify/verify.sh`):**
   Wait for server/worker pods (which run with `DISABLE_DB_MIGRATIONS=true`) to
   become healthy and confirm `verify-schema.sh` logs `PASS instance and
   workspaces up to date` before rolling out other spokes or starting the next
   stage.

## Rollback

Schema migrations are forward-only (`migrationsReversible: false`). Simply
reverting `image` to the prior stage will fail in `migrations/migrate.sh`
because the version guard rejects an inferred database version newer than
`APP_VERSION`.

To roll back a failed stage, revert the chart/module pin to the previous known
good stage **and** restore that stage's pre-upgrade Sync-wave backup via
`restore.fromObject` (`migrations/restore.sh`) in the same sync.
