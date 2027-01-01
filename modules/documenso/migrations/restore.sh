#!/usr/bin/env bash
# Restore hook: replay a backup (or a sanitized legacy dump) into the module database.
# Runs only when restore.fromObject is set (Sync hook wave -2, before the rollout; Documenso
# applies its own Prisma migrations at start, so a dump older than the image is migrated
# forward by the server, never the reverse: see migrations/migrate.md).
# Drops and recreates the public schema as the module role first, so the result equals the
# dump, not a merge. The dump re-creates pg_trgm and pgcrypto (trusted extensions: the module
# role owns the database, no superuser needed).
# RESTORE_OBJECT: gs://<bucket>/<object> or az://<account>/<container>/<object> (the hook, through
# axle-objects.sh) or file:///<path> (local dry runs and the chart test; tools/migrate/documenso-dry-run.sh).
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/axle-objects.sh"
: "${PGHOST:?}" "${PGPORT:?}" "${PGDATABASE:?}" "${PGUSER:?}" "${PGPASSWORD:?}" "${RESTORE_OBJECT:?}"
export PGSSLMODE="${PGSSLMODE:-require}" PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-15}"
log() { printf '[module-restore] %s\n' "$*"; }
work="${TMPDIR:-/tmp}/restore.sql.gz"
case "$RESTORE_OBJECT" in
  gs://*/*|az://*/*/*)
    axle_objects get "$RESTORE_OBJECT" "$work" || { log "ERROR: cannot read $RESTORE_OBJECT"; exit 1; }
    # tools/migrate (lib/objects.sh) writes <object>.sha256 beside every dump it uploads: verify it when present. A missing
    # sidecar (the module's own PreSync backups, dumps from before the tooling wrote one) is a warning unless
    # RESTORE_REQUIRE_SHA256=true; stat answers an absent object with empty output, so its failure is a store error.
    sum_ver=$(axle_objects stat "$RESTORE_OBJECT.sha256") || { log "ERROR: cannot stat $RESTORE_OBJECT.sha256"; exit 1; }
    if [ -n "$sum_ver" ]; then
      axle_objects get "$RESTORE_OBJECT.sha256" "$work.sha256" || { log "ERROR: cannot read $RESTORE_OBJECT.sha256"; exit 1; }
      want=$(awk '{print $1; exit}' "$work.sha256"); have=$(sha256sum "$work" | cut -d' ' -f1)
      [ "$want" = "$have" ] || { log "ERROR: sha256 of $RESTORE_OBJECT is $have, its .sha256 says $want"; exit 1; }
      log "sha256 verified against $RESTORE_OBJECT.sha256"
    elif [ "${RESTORE_REQUIRE_SHA256:-false}" = true ]; then
      log "ERROR: no $RESTORE_OBJECT.sha256 and RESTORE_REQUIRE_SHA256=true"; exit 1
    else
      log "WARNING: no $RESTORE_OBJECT.sha256 beside the dump; restoring without a checksum"
    fi
    ;;
  file:///*)
    cp "${RESTORE_OBJECT#file://}" "$work"
    if [ -f "${RESTORE_OBJECT#file://}.sha256" ]; then
      want=$(awk '{print $1; exit}' "${RESTORE_OBJECT#file://}.sha256"); have=$(sha256sum "$work" | cut -d' ' -f1)
      [ "$want" = "$have" ] || { log "ERROR: sha256 of $RESTORE_OBJECT is $have, its .sha256 says $want"; exit 1; }
      log "sha256 verified against ${RESTORE_OBJECT}.sha256"
    fi
    ;;
  *) log "ERROR: RESTORE_OBJECT must be gs://<bucket>/<object>, az://<account>/<container>/<object> or file:///<path>"; exit 1 ;;
esac
gzip -t "$work" || { log "ERROR: $RESTORE_OBJECT is not a gzip file"; exit 1; }
# Completeness checks run before the schema is dropped: a truncated or foreign object
# must fail without touching the database.
if [ "$(set +o pipefail; gunzip -c "$work" | head -c 5)" = PGDMP ]; then
  format=custom
  gunzip -c "$work" > "${work%.sql.gz}.dump"
  pg_restore --list "${work%.sql.gz}.dump" >/dev/null || { log "ERROR: pg_restore --list failed on $RESTORE_OBJECT"; exit 1; }
else
  format=plain
  head_lines=$(set +o pipefail; gunzip -c "$work" | head -n 40)
  grep -q '^-- PostgreSQL database dump' <<<"$head_lines" || { log "ERROR: $RESTORE_OBJECT has no pg_dump header"; exit 1; }
  gunzip -c "$work" | tail -n 20 | grep -q '^-- PostgreSQL database dump complete' \
    || { log "ERROR: $RESTORE_OBJECT is truncated (no pg_dump completion footer)"; exit 1; }
fi
# A gcloud sql export carries \restrict guards and GRANTs to cloudsqlsuperuser (Cloud SQL), a
# Flexible Server dump GRANTs to azure_pg_admin; the module role can replay neither, and
# tools/migrate/lib/sanitize-dump.py removes them before the upload.
if gunzip -c "$work" | grep -qE '^(\\restrict|GRANT .* TO (cloudsqlsuperuser|azure_pg_admin))'; then
  log "ERROR: dump is not sanitized (run tools/migrate/lib/sanitize-dump.py first)"; exit 1
fi
log "fetched $RESTORE_OBJECT ($(stat -c %s "$work") bytes)"
before=$(psql -tAqc "select count(*) from information_schema.tables where table_schema='public'")
log "tables before: $before; dropping public schema and replaying in one transaction"
# Reject real top-level transaction statements. COPY data and quoted bodies can
# contain the same words, so the scan skips COPY ... FROM stdin blocks,
# quoted strings, and dollar-quoted bodies, and only inspects statement-start lines.
if gunzip -c "$work" | awk '
  BEGIN { copy=0; dollar=""; quote=0 }
  copy { if ($0 == "\\.") copy=0; next }
  dollar != "" { if (index($0, dollar)) dollar=""; next }
  {
    line=$0
    if (quote) {
      i=1
      while (i <= length(line)) {
        if (substr(line, i, 1) == "\047") {
          if (substr(line, i+1, 1) == "\047") i+=2
          else { quote=0; break }
        } else i++
      }
      next
    }
    sub(/^[[:space:]]+/, "", line)
    if (line ~ /^--/ || line == "") next
    if (line ~ /^COPY[[:space:]].*FROM[[:space:]]+stdin;/) { copy=1; next }
    if (match(line, /\$[A-Za-z0-9_]*\$/)) {
      tag=substr(line, RSTART, RLENGTH)
      rest=substr(line, RSTART+RLENGTH)
      if (index(rest, tag) == 0) dollar=tag
    }
    n=split(line, chars, "")
    for (i=1; i<=n; i++) {
      if (chars[i] == "\047") {
        if (i<n && chars[i+1] == "\047") i++
        else quote=!quote
      }
    }
    if (line ~ /^(BEGIN|START[[:space:]]+TRANSACTION|COMMIT|ROLLBACK|ABORT|SAVEPOINT|RELEASE([[:space:]]+SAVEPOINT)?|PREPARE[[:space:]]+TRANSACTION|COMMIT[[:space:]]+PREPARED|ROLLBACK[[:space:]]+PREPARED)([[:space:];]|$)/) exit 2
  }
'; then
  :
else
  status=$?
  if [ "$status" -eq 2 ]; then
    log "ERROR: $RESTORE_OBJECT contains transaction control statements"; exit 1
  fi
  log "ERROR: cannot scan $RESTORE_OBJECT for transaction control statements"; exit 1
fi
{
  printf '%s\n' 'DROP SCHEMA public CASCADE;' 'CREATE SCHEMA public;'
  if [ "$format" = custom ]; then
    pg_restore --no-owner --no-privileges --exit-on-error -f - "${work%.sql.gz}.dump"
  else
    gunzip -c "$work"
  fi
} | psql --single-transaction -v ON_ERROR_STOP=1 -q >/dev/null
rm -f "${work%.sql.gz}.dump"
after=$(psql -tAqc "select count(*) from information_schema.tables where table_schema='public'")
latest=$(psql -tAqc "select coalesce(max(migration_name), '(none)') from _prisma_migrations where finished_at is not null" 2>/dev/null || echo '(no _prisma_migrations)')
counts=$(psql -tAqc 'select json_build_object('"'"'users'"'"', (select count(*) from "User"), '"'"'envelopes'"'"', (select count(*) from "Envelope"), '"'"'recipients'"'"', (select count(*) from "Recipient"), '"'"'documentData'"'"', (select count(*) from "DocumentData"))' 2>/dev/null || echo '{}')
rm -f "$work" "$work.sha256"
log "restore complete; tables after: $after; latest Prisma migration: $latest; counts: $counts"
