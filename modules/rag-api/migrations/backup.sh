#!/usr/bin/env bash
# PreSync backup hook: pg_dump of the module database to the tenant backup bucket.
# Identity: the pod's KSA through identity-token.sh (Workload Identity on GKE, Entra Workload
# Identity on AKS). No credential is printed; the token lives in a shell variable only.
# Storage: axle-objects.sh (plan unit A3); BACKUP_BUCKET is an object URL (az://<account>/<container> on
# Azure) or a GCS bucket name, and the object URL lands in the result line. A <object>.sha256 sidecar is written
# beside the dump.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/axle-objects.sh"
: "${PGHOST:?}" "${PGPORT:?}" "${PGDATABASE:?}" "${PGUSER:?}" "${PGPASSWORD:?}" "${BACKUP_BUCKET:?}" "${BACKUP_PREFIX:?}" "${MODULE_VERSION:?}"
export PGSSLMODE="${PGSSLMODE:-require}" PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-15}"
ts=$(date -u +%Y%m%dT%H%M%SZ)
obj="${BACKUP_PREFIX}/pre-upgrade-${ts}.sql.gz"
log() { printf '[module-backup] %s\n' "$*"; }

log "database $PGDATABASE@$PGHOST:$PGPORT, module version $MODULE_VERSION"
tables=$(psql -tAqc "select count(*) from information_schema.tables where table_schema='public'")
log "tables in public schema: $tables"
# A level-9 dump of the 2 GiB pilot database exceeded the Argo sync window.
# Fast compression keeps the backup restorable and lets the pre-upgrade hook finish.
pg_dump --no-owner --no-privileges --format=plain | gzip -1 > /tmp/dump.sql.gz
size=$(stat -c %s /tmp/dump.sql.gz)
sha=$(sha256sum /tmp/dump.sql.gz | cut -d' ' -f1)
log "dump ready: $size bytes sha256 $sha"

url=$(axle_objects_join "$BACKUP_BUCKET" "$obj")
gen=$(axle_objects put "$url" /tmp/dump.sql.gz application/gzip) || { log "ERROR: upload failed"; exit 1; }
log "written ${url} generation $gen"
# <object>.sha256 beside the dump (sha256sum format), as tools/migrate writes it: restore.sh checks it and
# restore.sh --verify-only (axle-conformance backup-restore) requires it.
printf '%s  %s\n' "$sha" "${obj##*/}" > /tmp/dump.sql.gz.sha256
axle_objects put "${url}.sha256" /tmp/dump.sql.gz.sha256 text/plain >/dev/null || { log "ERROR: checksum upload failed"; exit 1; }
log "written ${url}.sha256"
printf '{"object":"%s","generation":"%s","bytes":%s,"sha256":"%s","tables":%s,"moduleVersion":"%s"}\n' \
  "$url" "$gen" "$size" "$sha" "$tables" "$MODULE_VERSION"
