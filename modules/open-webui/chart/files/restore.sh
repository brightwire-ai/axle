#!/usr/bin/env bash
# Restore hook: replay a pre-upgrade backup object into the module database.
# Runs only when restore.fromObject is set (Sync hook, before the migration).
# Drops and recreates the public schema as the module role first, so the
# result equals the backup, not a merge.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/axle-objects.sh"
: "${PGHOST:?}" "${PGPORT:?}" "${PGDATABASE:?}" "${PGUSER:?}" "${PGPASSWORD:?}" "${RESTORE_OBJECT:?}"
export PGSSLMODE="${PGSSLMODE:-require}" PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-15}"
log() { printf '[module-restore] %s\n' "$*"; }
case "$RESTORE_OBJECT" in gs://*/*|az://*/*/*) ;; *) log "ERROR: RESTORE_OBJECT must be gs://<bucket>/<object> or az://<account>/<container>/<object>"; exit 1 ;; esac
axle_objects get "$RESTORE_OBJECT" /tmp/restore.sql.gz || { log "ERROR: cannot read $RESTORE_OBJECT"; exit 1; }
# tools/migrate (lib/objects.sh) writes <object>.sha256 beside every dump it uploads: verify it when present. A missing
# sidecar (the module's own PreSync backups, dumps from before the tooling wrote one) is a warning unless
# RESTORE_REQUIRE_SHA256=true; stat answers an absent object with empty output, so its failure is a store error.
sum_ver=$(axle_objects stat "$RESTORE_OBJECT.sha256") || { log "ERROR: cannot stat $RESTORE_OBJECT.sha256"; exit 1; }
if [ -n "$sum_ver" ]; then
  axle_objects get "$RESTORE_OBJECT.sha256" "/tmp/restore.sql.gz.sha256" || { log "ERROR: cannot read $RESTORE_OBJECT.sha256"; exit 1; }
  want=$(awk '{print $1; exit}' "/tmp/restore.sql.gz.sha256"); have=$(sha256sum "/tmp/restore.sql.gz" | cut -d' ' -f1)
  [ "$want" = "$have" ] || { log "ERROR: sha256 of $RESTORE_OBJECT is $have, its .sha256 says $want"; exit 1; }
  log "sha256 verified against $RESTORE_OBJECT.sha256"
elif [ "${RESTORE_REQUIRE_SHA256:-false}" = true ]; then
  log "ERROR: no $RESTORE_OBJECT.sha256 and RESTORE_REQUIRE_SHA256=true"; exit 1
else
  log "WARNING: no $RESTORE_OBJECT.sha256 beside the dump; restoring without a checksum"
fi
log "fetched $RESTORE_OBJECT ($(stat -c %s /tmp/restore.sql.gz) bytes)"
before=$(psql -tAqc "select count(*) from information_schema.tables where table_schema='public'")
log "tables before: $before; dropping public schema"
psql -v ON_ERROR_STOP=1 -qc "DROP SCHEMA public CASCADE; CREATE SCHEMA public;"
gunzip -c /tmp/restore.sql.gz | psql -v ON_ERROR_STOP=1 -q
after=$(psql -tAqc "select count(*) from information_schema.tables where table_schema='public'")
log "restore complete; tables after: $after"
