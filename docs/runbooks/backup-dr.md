# Backup and disaster recovery

A human performs every restore. An agent may read backup freshness, name the database and the timestamp, and propose the path. Break-glass stays a time-boxed grant on a named human identity, requested by that person ([ADR-001](../adr/ADR-001-planes-and-identities.md), [ADR-006](../adr/ADR-006-operating-model.md) (5)). The restore itself goes through declared state and Jobs ([ADR-003](../adr/ADR-003-hub-spoke-contract.md)).

[PRD 20](../prd/axle-platform-prd.md) is the posture: regional Postgres with point-in-time recovery, per-tenant sidecar backups, and hub state that can be rebuilt on a fresh cluster from the fleet repository plus those backups. A restore drill is a release gate for a major version. The recovery point for each asset is the freshness column below.

## Coverage

| Asset | Backed up by | How often | Where it lands | How freshness is checked |
|---|---|---|---|---|
| Shared Postgres on Cloud SQL (platform databases, including `control_api`, and the per-tenant module databases) | Automated backups and point-in-time recovery, `point_in_time_recovery_enabled` in [`terraform/gcp/modules/sql`](../../terraform/gcp/modules/sql/main.tf) | Daily at `backup_start_time` (default 02:00 UTC). Transaction logs are kept for `pitr_days` (default 7, range 1–7). `retained_backups` daily backups are kept (default 14, range 7–365) | The Cloud SQL backup location for that instance | A human reads the instance's latest restorable time. It has to fall inside the log-retention window |
| Azure Database for PostgreSQL Flexible Server (platform server and any `extra_servers`) | Automated backups. The point-in-time window is `backup_retention_days` in [`terraform/azure/modules/postgres`](../../terraform/azure/modules/postgres/variables.tf) (default 14, range 7–35). Geo-redundant backup is off unless set at create, and it cannot be changed later. Zone-redundant HA (`ha_enabled`) is availability of the live server, separate from this backup | Continuous within the retention window | Azure-managed backups for that server | A human reads the server's earliest and latest restore points |
| Control API database | The row above. On Azure the database name is `control_api` on the platform server ([`terraform/azure/modules/postgres/README.md`](../../terraform/azure/modules/postgres/README.md)). Hub state for a fresh cluster is this database plus the fleet repository ([PRD 20](../prd/axle-platform-prd.md)) | Same as the server | Same as the server | Same as the server |
| Tenant sidecar state | The sidecar backup loop ([`docs/runbooks/agent-memory.md`](agent-memory.md) section 5, [`services/sidecar/README.md`](../../services/sidecar/README.md)) | `sidecar.backupSchedule`, default `0 */6 * * *` ([`charts/axle-spoke/values.yaml`](../../charts/axle-spoke/values.yaml)) | The tenant backup bucket. `sidecar.backupInclude` defaults to `overlay`, `workspace`, `memory`, `tenant-skills`, `mempalace`. `sessions` and the memorySearch index are derived and are left out | Telemetry `backup` fields, and audit events `sidecar.backup.completed` / `sidecar.backup.failed`. A manual run is a human step (agent-memory section 5) |
| Module databases | The module's backup hook, into the tenant backup bucket ([PRD 14.2 M4](../prd/axle-platform-prd.md)). An upgrade runs that hook before migrate | On each module upgrade, and whenever conformance runs the hook | Object `<slug>/modules/<name>/…` plus a `.sha256` sidecar. Fleet restore of one module is [guide section 8](../operations/fleet-operations-guide.md): `restore.fromObject` for one sync, then a second pull request that unsets it | Conformance check `backup-restore` ([`tools/conformance/README.md`](../../tools/conformance/README.md)): download, sidecar match, and `pg_restore --list` or a plain-dump header check. The check does not write the live database |
| Object buckets (tenant backup, documents, module buckets) | Object versioning. GCP: [`terraform/gcp/modules/storage`](../../terraform/gcp/modules/storage/main.tf) (versioning on; default 10 noncurrent versions, noncurrent age 90 days; live backup objects become noncurrent after `backup_retention_days`, default 30). Azure blobs: [`terraform/azure/modules/storage`](../../terraform/azure/modules/storage/main.tf) (versioning on, soft delete `soft_delete_days`, default 14) | On each write | Noncurrent versions in the same bucket | A human lists versions and reads the generation time. Audit objects are immutable: a rewrite of an existing audit object is refused, so they are not a restore target |
| Module PVCs (`planka-data` and the other module data volumes) | Not backed up. `backupInclude` on those volumes is still deferred | — | — | There is no freshness signal. Treat a PVC as recoverable only after a drill has recorded one |

Gateway state on the spoke volume is the sidecar row. Putting it back is the human `import-state.sh` pattern in [guide section 11](../operations/fleet-operations-guide.md), not a database point-in-time restore.

## Point-in-time restore of one database

Use this when one database is wrong and the server is still up. The live server stays in place. The human works on a new instance or server.

1. Open a ticket. Name the database, the timestamp inside the retention window, and the reason. Leave row contents and secret values off the ticket.
2. Create a new Cloud SQL instance, or a new Flexible Server, from point-in-time recovery at that timestamp. The original stays up. The new target holds every database as of that timestamp, and the later step copies only the one database that is being restored.
3. On the new target, confirm the database is present and run a read-only integrity check (a count the module's own check already knows, or `pg_restore --list` of a dump taken from the clone). Record pass or fail on the ticket.
4. Move only that database back to the live server.
   - A module database: dump it from the clone into the tenant backup bucket and restore with `restore.fromObject` for one sync ([guide section 8](../operations/fleet-operations-guide.md)). A second pull request unsets `restore.fromObject`.
   - Gateway files: the human `import-state.sh` path, from the sidecar archive in the tenant backup bucket. That archive is the sidecar row above. It is not on the SQL clone.
   - A platform database (`control_api` and the others on the same server): a human Job loads that database alone. The applications keep the original host until declared state says otherwise.
5. Delete the clone after the ticket records success. A clone left beside the original does not change Terraform state.

### Azure: the restored server replaces the original

Flexible Server point-in-time recovery always creates a new server. Adopt it as the platform server only when the original is the one being retired. The note in [`terraform/azure/modules/postgres/README.md`](../../terraform/azure/modules/postgres/README.md) is the state handling:

- Set `platform_server_name` (env `postgres_platform_server_name`) to the restored server's name. The default name stays `psql-<prefix>-platform-<suffix>` while this is null.
- `terraform state rm` the original server, its configurations, and its databases, then `terraform import` the restored server and databases at the same addresses.
- The restore keeps the administrator password, so the password already in Terraform state still matches. Changing `platform_server_name` later forces replacement.

Do that remove-and-import only for the server Terraform should own. Record the break-glass window first when the change is applied by hand ([ADR-006](../adr/ADR-006-operating-model.md) (5)). Make the result declarative the same day.

## Full restore (last resort)

This is destructive. Replacing the live server, or cutting every client over to a server restored at one timestamp, rewinds every database on that server, including databases that were healthy.

A human hub admin approves it on the ticket before anyone starts. The ticket names the timestamp, every database on the server, and the approver. The hand change to the cloud project is break-glass: the same person records `POST /api/tenants/<slug>/breakglass` with identity, ticket, reason, and `durationMinutes` of at most 60 (slug `hub` for platform-wide work) on their own identity before the change, and revokes it when the declarative pull request is open.

After the cutover, Azure follows the re-import in the point-in-time section. On Cloud SQL, the human hub admin updates Terraform so `postgres_instance_name` is the restored instance before anyone deletes the retired one. A Cloud SQL name cannot be reused for about a week after deletion (`terraform/gcp/modules/sql` variable `postgres_instance_name`). Argo restores cluster objects from git. It does not restore a database. Delete the retired server only after the ticket records that applications are on the new target.

Prefer the single-database path whenever the server still accepts connections.

## Restore drill

A drill proves a restore without writing production.

- The target is a clone or a scratch database. The live database is not the target.
- Conformance `backup-restore` without `--drills` is verify-only. With `--drills` it restores into a scratch database named `<db>_conf_<run>` that the Job creates and drops ([`tools/conformance/README.md`](../../tools/conformance/README.md)).
- A sidecar drill is a human `POST` to `127.0.0.1:9090/backup/run` inside the sidecar container, then `sidecar.backup.completed` and a new object in the backup bucket. Restoring that archive onto the live gateway is not a drill.
- Run the drill before a major version ships ([PRD 20](../prd/axle-platform-prd.md)), and again when a backup provider, a module backup hook, or the Postgres module changes.
- Record the timestamp, the scratch target, the checks that passed, and that production was not written. That note is the release-gate evidence. It carries no row contents and no secret values.

## Known gotchas

- A restored Flexible Server keeps the administrator password and drops the Terraform name of the original until the re-import above. The next apply recreates the original if state still points at it.
- Geo-redundant backup on Flexible Server is fixed at create.
- Cloud SQL point-in-time recovery follows transaction-log retention (`pitr_days`, 1–7 days), which is shorter than the count of daily backups (`retained_backups`).
- A clone does not move Private Service Access, vault secrets, or the fleet `database.host`. Clients stay on the original until a pull request changes declared state.
- The sidecar archive omits `sessions` and the memorySearch index. Rebuild them after a file restore.
- Module PVC data has no backup in this table.
- Bucket versions age out (`max_noncurrent_versions`, `noncurrent_version_days`, Azure soft delete). Read the live Terraform values before promising an old object.
- Audit objects cannot be overwritten. A rebuild reads them; it does not restore over them.

## Pre-migration capture failure (`agent-db-migrate`)

During an OpenClaw upgrade, the `agent-db-migrate` init container runs `openclaw doctor --fix --non-interactive` with `AXLE_REQUIRE_PRE_MIGRATION_CAPTURE=1` and stores the pre-migration capture on the PVC under `runtime.update-captures/doctor-<uuid>/` (mounted only in `agent-db-migrate`, never in `gateway`).

Agent SQLite databases live under `runtime/agents/*/agent/openclaw-agent.sqlite`. Sidecar backups cover `overlay`, `workspace`, `memory`, `tenant-skills`, and `mempalace` (see [Coverage](#coverage)); they do **not** include `runtime/` agent SQLite databases. The only valid recovery evidence for those databases is a snapshot of the `openclaw-state` volume taken before the upgrade.

A pre-migration capture failure leaves **local pre-migration recovery evidence uncertain**. It does **not** establish that scheduled sidecar backups failed or that data was lost, and it is distinct from migration stamp verification. On current images, `agent-db-migrate` fails closed before mutating agent SQLite databases; older unpatched images may have logged `Original state capture was unavailable` and continued.

When capture fails:

1. **Inspect the diagnostic without exposing policy contents.** Run `kubectl -n <ns> logs <pod> -c agent-db-migrate` and record the failing path and reason. Never paste `/axle/policy/policy.json` contents, config values, or secrets into issues, tickets, or chat.
2. **Allow transient rotations to settle.** If the failure reports `include alias changed during capture` or `Original update resource link target changed during capture`, a Kubernetes projected ConfigMap (`..data`) rotated while capture was running. Wait for the ConfigMap rollout to settle and let Kubernetes retry the init container.
3. **Verify the state-volume snapshot and partial capture files.** Confirm a usable snapshot of the `openclaw-state` volume exists from before the upgrade. Do not treat a sidecar backup as evidence for agent SQLite databases. If you inspect `runtime.update-captures/` on the PVC, treat any directory containing `manifest.json.partial` (or missing `manifest.json`) as incomplete evidence and preserve it until recovery is complete. Failed retries leave those unsealed directories behind; upstream retirement skips them, so they continue to consume PVC space until a human removes them after recovery.
4. **Fix the root cause or roll back — do not relax file identity checks.** Check that `runtime.update-captures` exists as a real directory (not a symlink) owned by uid `1000` with mode `0700`, check that `/axle/policy/policy.json` is readable as a regular file behind the projected mount, and check free space on the state volume (`2 *` agent DB bytes plus headroom). Doctor's original-state capture times out after 600 seconds; `gateway.agentDbMigrate.maxMinutes` (default 45) is the init-container timeout around the whole `doctor --fix` run. A timeout is fatal while `AXLE_REQUIRE_PRE_MIGRATION_CAPTURE=1`. If the upgrade cannot proceed cleanly, pin the previous gateway digest to roll back; if an older unpatched image already mutated agent databases, restore the pre-upgrade state-volume snapshot before starting the previous digest.
5. **Break-glass override (last resort).** Only after a human verifies a usable state-volume snapshot of the agent SQLite databases and records a break-glass window, temporarily set `AXLE_REQUIRE_PRE_MIGRATION_CAPTURE: "0"` via `gateway.extraEnv` for the single migration boot. That override is also rendered onto the `gateway` container; it is unused there. Confirm the migration stamp and uniform `PRAGMA user_version`, then remove the override in the follow-up pull request.

## Pre-migration capture retention

A successful capture writes a sealed `runtime.update-captures/doctor-<uuid>/` directory that holds a full copy of every agent DB plus policy and config files. That copy stays on the PVC after migration. Upstream retires sealed standalone Doctor captures older than 30 days only when Doctor runs. After a successful upgrade the version stamp skips Doctor until the next OpenClaw version bump, so sealed captures persist until a human deletes them.

After the upgrade is verified (migration stamp present and every agent DB at the expected `PRAGMA user_version`):

1. Confirm the pre-upgrade state-volume snapshot is still usable.
2. Delete sealed `runtime.update-captures/doctor-<uuid>/` directories that are no longer needed.
3. Leave unsealed directories in place until recovery is complete, then delete them so later retries do not fill the volume.

Account for this extra PVC usage when sizing the state volume and when taking the pre-upgrade snapshot: the volume must hold the live databases, Doctor `.bak` copies, and the capture snapshot at the same time.
