#!/usr/bin/env bash
# Daily hub chat database backup (axle card 1904587618964735108): pg_dump the
# Mattermost database into gs://<bucket>/chat/<hub slug>/<timestamp>.sql.gz plus
# a .sha256 sidecar. Dump format contract: files/chat/restore.sh
# (chat.restore.fromObject) reads exactly this plain-SQL gzip stream
# (--no-owner --no-privileges) and its sidecar.
#
# The datasource is MM_CONFIG (Secret hub-chat-db, key MM_CONFIG), the same DSN
# the Mattermost Deployment uses. It reaches this script as an env var and is
# never echoed; pg_dump takes it as a conninfo string. PGOPTIONS pins the
# session read-only, so the dump cannot write to the database even by accident.
#
# The Job's identity (Terraform GSA hub-chat-backup@) holds objectCreator on the
# bucket only: no read, no delete. Verification is therefore done on the dump
# before it is uploaded — a non-empty stream that decompresses, carries the
# pg_dump header and the completion footer (the same checks restore.sh applies),
# and whose sha256 is written as the sidecar — and a successful upload (HTTP 200,
# new generation) is what completes the Job.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/axle-objects.sh"
log() { printf '[chat-backup] %s\n' "$*"; }

: "${BACKUP_BUCKET:?}" "${BACKUP_HUB_SLUG:?}" "${MM_CONFIG:?}"
[ -n "${MM_CONFIG// /}" ] || { log "ERROR: MM_CONFIG is empty"; exit 1; }

ts=$(date -u +%Y%m%dT%H%M%SZ)
key="chat/${BACKUP_HUB_SLUG%/}/${ts}.sql.gz"
obj=$(axle_objects_join "$BACKUP_BUCKET" "$key")
work=/tmp/chat-backup
mkdir -p "$work"

log "dumping the chat database (read-only) into $obj"
PGOPTIONS='-c default_transaction_read_only=on' \
  pg_dump --no-owner --no-privileges "$MM_CONFIG" | gzip > "$work/dump.sql.gz"

# Verify what will be uploaded: a non-empty, complete plain-SQL dump (the same
# checks restore.sh applies to a plain dump).
bytes=$(stat -c %s "$work/dump.sql.gz")
[ "$bytes" -gt 0 ] || { log "ERROR: pg_dump produced an empty stream"; exit 1; }
gzip -t "$work/dump.sql.gz" 2> /dev/null || { log "ERROR: the dump is not a valid gzip stream"; exit 1; }
head_lines=$(set +o pipefail; gunzip -c "$work/dump.sql.gz" | head -n 40)
grep -q '^-- PostgreSQL database dump' <<< "$head_lines" \
  || { log "ERROR: the dump has no pg_dump header"; exit 1; }
gunzip -c "$work/dump.sql.gz" | tail -n 20 | grep -q '^-- PostgreSQL database dump complete' \
  || { log "ERROR: the dump has no pg_dump completion footer (truncated)"; exit 1; }
sum=$(sha256sum "$work/dump.sql.gz" | cut -d' ' -f1)
printf '%s  %s.sql.gz\n' "$sum" "$ts" > "$work/dump.sql.gz.sha256"

axle_objects put "$obj" "$work/dump.sql.gz" application/gzip > /dev/null \
  || { log "ERROR: cannot upload $obj"; exit 1; }
axle_objects put "$obj.sha256" "$work/dump.sql.gz.sha256" text/plain > /dev/null \
  || { log "ERROR: cannot upload $obj.sha256"; exit 1; }

rm -f "$work/dump.sql.gz" "$work/dump.sql.gz.sha256"
log "backup complete: $obj ($bytes bytes, sha256 $sum)"
