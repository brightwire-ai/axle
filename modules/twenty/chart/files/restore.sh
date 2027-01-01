#!/usr/bin/env bash
# Restore hook: replay a pre-upgrade backup object into the module database.
# Runs only when restore.fromObject is set (Sync hook, before the migration).
# Drops every non-system schema (Twenty keeps core, metadata and workspace_*
# schemas) and empties public (extensions kept), so the result equals the backup, not a merge.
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
# Completeness checks run before any schema is dropped: a truncated or foreign object
# must fail without touching the database.
gzip -t /tmp/restore.sql.gz 2>/dev/null || { log "ERROR: $RESTORE_OBJECT is not a valid gzip stream"; exit 1; }
if [ "$(set +o pipefail; gunzip -c /tmp/restore.sql.gz | head -c 5)" = PGDMP ]; then
  format=custom
  gunzip -c /tmp/restore.sql.gz > /tmp/restore.dump
  pg_restore --list /tmp/restore.dump >/dev/null || { log "ERROR: pg_restore --list failed on $RESTORE_OBJECT"; exit 1; }
else
  format=plain
  head_lines=$(set +o pipefail; gunzip -c /tmp/restore.sql.gz | head -n 40)
  grep -q '^-- PostgreSQL database dump' <<<"$head_lines" || { log "ERROR: $RESTORE_OBJECT has no pg_dump header"; exit 1; }
  gunzip -c /tmp/restore.sql.gz | tail -n 20 | grep -q '^-- PostgreSQL database dump complete' \
    || { log "ERROR: $RESTORE_OBJECT is truncated (no pg_dump completion footer)"; exit 1; }
fi
# Empty the public schema without touching the extensions in it: `DROP SCHEMA public CASCADE`
# also drops the extensions the provisioning Job created as postgres (vector, uuid-ossp, ...),
# and the module role cannot re-create them ("Must be superuser to create this extension";
# tenant-f rag-api, 2026-09-21). Objects that belong to an extension (pg_depend)
# deptype 'e') stay; everything else in public goes, so the result equals the dump.
before=$(psql -tAqc "select count(*) from information_schema.tables where table_schema='public'")
log "tables before: $before; dropping the non-system schemas and the public objects (extensions kept) and replaying in one transaction"
# Reject real top-level transaction statements. COPY data and quoted bodies can
# contain the same words, so the scan skips COPY ... FROM stdin blocks,
# quoted strings, and dollar-quoted bodies, and only inspects statement-start lines.
if gunzip -c /tmp/restore.sql.gz | awk '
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
# Stale completion markers must not survive a restore. Schema drops and the replay share one transaction.
drop_schemas=$(psql -v ON_ERROR_STOP=1 -tAqc "select format('DROP SCHEMA %I CASCADE;', nspname) from pg_namespace where nspname not in ('pg_catalog','information_schema','pg_toast','public','axle_migrate') and nspname not like 'pg_temp%' and nspname not like 'pg_toast_temp%'")
{
  printf '%s\n' 'DROP SCHEMA IF EXISTS axle_migrate CASCADE;'
  [ -z "$drop_schemas" ] || printf '%s\n' "$drop_schemas"
  cat <<'SQL'
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT format('DROP %s IF EXISTS %I.%I CASCADE',
      CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE'
                     WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END, n.nspname, c.relname) AS q
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','S','f')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
  LOOP EXECUTE r.q; END LOOP;
  FOR r IN
    SELECT format('DROP TYPE IF EXISTS %I.%I CASCADE', n.nspname, t.typname) AS q
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typtype IN ('e','d','r')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
  LOOP EXECUTE r.q; END LOOP;
  FOR r IN
    SELECT format('DROP %s IF EXISTS %s CASCADE', CASE p.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END, p.oid::regprocedure) AS q
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP EXECUTE r.q; END LOOP;
END $$;
SQL
  if [ "$format" = custom ]; then
    pg_restore --no-owner --no-privileges --exit-on-error -f - /tmp/restore.dump
  else
    gunzip -c /tmp/restore.sql.gz
  fi
} | psql --single-transaction -v ON_ERROR_STOP=1 -q
rm -f /tmp/restore.dump
after=$(psql -tAqc "select count(*) from information_schema.tables where table_schema='public'")
log "restore complete; tables after: $after"
