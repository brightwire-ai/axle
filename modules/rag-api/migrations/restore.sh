#!/usr/bin/env bash
# Restore hook: replay a pre-upgrade backup object into the module database.
# Runs only when restore.fromObject is set (Sync hook, before the migration).
# Empties the public schema as the module role first (extensions kept), so the
# result equals the backup, not a merge.
#
# restore.sh --verify-only (axle-conformance backup-restore, plan unit A15): download the object, require its .sha256
# sidecar and match it, then list the dump (pg_restore --list for a custom-format dump; gzip integrity, the pg_dump
# header and completion footer and the statement count for a plain one). Prints one JSON line and never connects to
# a database, so it needs no PG* variable.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/axle-objects.sh"
log() { printf '[module-restore] %s\n' "$*"; }
restore_tmp=$(mktemp -d "${TMPDIR:-/tmp}/axle-restore.XXXXXX")
trap 'rm -rf "$restore_tmp"' EXIT
work="$restore_tmp/restore.sql.gz"
dump="$restore_tmp/restore.dump"

# Scan restore SQL before the database is changed. Quoted text, COPY data, and
# comments may contain the same words as transaction statements.
scan_restore_sql() {
  cat > "$restore_tmp/scan.awk" <<'AWK'
# Scan plain restore SQL. Exit 0 when the dump is acceptable, 2 for a
# top-level transaction statement, 3 for a client command restore does not accept.
BEGIN {
  sq = 0; dq = 0; es = 0; dollar = ""; linec = 0; block = 0; copy = 0
  scs = 1
  stmt = ""; raw = ""; bol = 1; seen_sql = 0
  restrict_key = ""; restrict_seen = 0; unrestrict_seen = 0
}
function fail(code) { exit code }
function is_ident(c) {
  return c ~ /[A-Za-z0-9_]/
}
function norm(s,   t) {
  t = toupper(s)
  gsub(/[[:space:]]+/, " ", t)
  sub(/^ /, "", t)
  sub(/ $/, "", t)
  return t
}
function txn(s) {
  if (s ~ /^(BEGIN|START TRANSACTION|COMMIT|END|ROLLBACK|ABORT|SAVEPOINT|RELEASE)( |$)/) return 1
  if (s ~ /^PREPARE TRANSACTION( |$)/) return 1
  return 0
}
function finish_stmt(   s, r) {
  s = norm(stmt)
  r = norm(raw)
  stmt = ""
  raw = ""
  if (s == "") return
  seen_sql = 1
  if (unrestrict_seen) fail(3)
  if (txn(s)) fail(2)
  gsub(/'/, "", r)
  if (r ~ /^SET STANDARD_CONFORMING_STRINGS (=|TO) (ON|TRUE|1|OFF|FALSE|0)$/) {
    if (r ~ /(OFF|FALSE|0)$/) scs = 0
    else scs = 1
  }
  if (s ~ /^COPY / && s ~ / FROM STDIN( |$)/) copy = 1
}
function meta(line,   key) {
  sub(/^[[:space:]]+/, "", line)
  if (line ~ /^\\restrict [^[:space:]]+$/) {
    key = line
    sub(/^\\restrict /, "", key)
    if (restrict_seen || unrestrict_seen || seen_sql) fail(3)
    restrict_seen = 1
    restrict_key = key
    return
  }
  if (line ~ /^\\unrestrict [^[:space:]]+$/) {
    key = line
    sub(/^\\unrestrict /, "", key)
    if (!restrict_seen || unrestrict_seen || key != restrict_key) fail(3)
    unrestrict_seen = 1
    return
  }
  fail(3)
}
{
  line = $0
  sub(/\r$/, "", line)
  if (copy) {
    if (line == "\\.") copy = 0
    next
  }
  n = length(line)
  i = 1
  bol = 1
  while (i <= n) {
    c = substr(line, i, 1)
    nxt = (i < n) ? substr(line, i + 1, 1) : ""
    if (linec) break
    if (block) {
      if (c == "*" && nxt == "/") { block--; i += 2; continue }
      if (c == "/" && nxt == "*") { block++; i += 2; continue }
      i++
      continue
    }
    if (dollar != "") {
      if (substr(line, i, length(dollar)) == dollar) {
        i += length(dollar)
        dollar = ""
        bol = 0
        continue
      }
      i++
      continue
    }
    if (sq) {
      if ((es || !scs) && c == "\\") { i += 2; continue }
      if (c == "'") {
        if (nxt == "'") { i += 2; continue }
        sq = 0; es = 0; raw = raw c; i++; bol = 0
        continue
      }
      raw = raw c
      i++
      continue
    }
    if (dq) {
      if (c == "\"") {
        if (nxt == "\"") { raw = raw c nxt; i += 2; continue }
        dq = 0; raw = raw c; i++; bol = 0
        continue
      }
      raw = raw c
      i++
      continue
    }
    if (c == "-" && nxt == "-") { linec = 1; break }
    if (c == "/" && nxt == "*") { block = 1; i += 2; continue }
    if (bol && c ~ /[[:space:]]/) { i++; continue }
    if (bol && c == "\\") { meta(line); next }
    bol = 0
    if (c == "'") {
      prev = (i > 1) ? substr(line, i - 1, 1) : ""
      prev2 = (i > 2) ? substr(line, i - 2, 1) : ""
      es = ((prev == "E" || prev == "e") && !is_ident(prev2)) ? 1 : 0
      sq = 1
      stmt = stmt " "
      raw = raw c
      i++
      continue
    }
    if (c == "\"") { dq = 1; stmt = stmt " "; raw = raw c; i++; continue }
    if (c == "$") {
      tag = "$"
      j = i + 1
      if (j <= n && substr(line, j, 1) ~ /[A-Za-z_]/) {
        while (j <= n && substr(line, j, 1) ~ /[A-Za-z0-9_]/) {
          tag = tag substr(line, j, 1)
          j++
        }
      }
      if (j <= n && substr(line, j, 1) == "$") {
        dollar = tag "$"
        stmt = stmt " "
        i = j + 1
        continue
      }
    }
    if (c == ";") { finish_stmt(); i++; bol = 1; continue }
    stmt = stmt c
    raw = raw c
    i++
  }
  linec = 0
  if (sq || dq || dollar != "" || block) stmt = stmt " "
}
END {
  if (copy || sq || dq || dollar != "" || block) fail(3)
  if (norm(stmt) != "" || norm(raw) != "") finish_stmt()
  if (restrict_seen && !unrestrict_seen) fail(3)
}
AWK
  awk -f "$restore_tmp/scan.awk"
}
refuse_restore_sql() {
  local status=0
  scan_restore_sql || status=$?
  if [ "$status" -eq 0 ]; then
    return 0
  fi
  if [ "$status" -eq 2 ]; then
    log "ERROR: $RESTORE_OBJECT contains transaction control statements"; exit 1
  fi
  if [ "$status" -eq 3 ]; then
    log "ERROR: $RESTORE_OBJECT contains a client command restore does not accept"; exit 1
  fi
  log "ERROR: cannot scan $RESTORE_OBJECT"; exit 1
}
VERIFY_ONLY=0
case "${1:-}" in --verify-only) VERIFY_ONLY=1 ;; '') ;; *) log "ERROR: unknown argument $1 (only --verify-only)"; exit 2 ;; esac
if [ "$VERIFY_ONLY" = 1 ]; then
  : "${RESTORE_OBJECT:?}"
  RESTORE_REQUIRE_SHA256=true
else
  : "${PGHOST:?}" "${PGPORT:?}" "${PGDATABASE:?}" "${PGUSER:?}" "${PGPASSWORD:?}" "${RESTORE_OBJECT:?}"
  export PGSSLMODE="${PGSSLMODE:-require}" PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-15}"
fi
case "$RESTORE_OBJECT" in gs://*/*|az://*/*/*) ;; *) log "ERROR: RESTORE_OBJECT must be gs://<bucket>/<object> or az://<account>/<container>/<object>"; exit 1 ;; esac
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
log "fetched $RESTORE_OBJECT ($(stat -c %s "$work") bytes)"
# Completeness checks run for every restore, not only --verify-only: a truncated or foreign
# object must fail before the public schema is emptied.
gzip -t "$work" 2>/dev/null || { log "ERROR: $RESTORE_OBJECT is not a valid gzip stream"; exit 1; }
if [ "$(set +o pipefail; gunzip -c "$work" | head -c 5)" = PGDMP ]; then
  format=custom
  gunzip -c "$work" > "$dump"
  entries=$(pg_restore --list "$dump" | grep -cv '^;') || { log "ERROR: pg_restore --list failed on $RESTORE_OBJECT"; exit 1; }
else
  format=plain
  head_lines=$(set +o pipefail; gunzip -c "$work" | head -n 40)
  grep -q '^-- PostgreSQL database dump' <<<"$head_lines" || { log "ERROR: $RESTORE_OBJECT has no pg_dump header"; exit 1; }
  gunzip -c "$work" | tail -n 20 | grep -q '^-- PostgreSQL database dump complete' \
    || { log "ERROR: $RESTORE_OBJECT is truncated (no pg_dump completion footer)"; exit 1; }
  entries=$(gunzip -c "$work" | grep -cE '^(CREATE|ALTER|COPY|SELECT pg_catalog\.setval) ' || true)
fi
if [ "$VERIFY_ONLY" = 1 ]; then
  log "verified $RESTORE_OBJECT: $format dump, $entries entries; nothing restored (--verify-only)"
  printf '{"object":"%s","verified":true,"format":"%s","entries":%s,"bytes":%s,"sha256":"%s"}\n' \
    "$RESTORE_OBJECT" "$format" "$entries" "$(stat -c %s "$work")" "$have"
  rm -f "$work" "$work".sha256
  exit 0
fi
# Empty the public schema without touching the extensions in it: `DROP SCHEMA public CASCADE`
# also drops the extensions the provisioning Job created as postgres (vector, uuid-ossp, ...),
# and the module role cannot re-create them ("Must be superuser to create this extension";
# tenant-f rag-api, 2026-09-21). Objects that belong to an extension (pg_depend
# deptype 'e') stay; everything else in public goes, so the result equals the dump.
# Scan the SQL that will be replayed, before the database is changed.
sql="$restore_tmp/restore.sql"
if [ "$format" = custom ]; then
  pg_restore --no-owner --no-privileges --exit-on-error -f "$sql" "$dump"
else
  gunzip -c "$work" > "$sql"
fi
refuse_restore_sql < "$sql"
before=$(psql -tAqc "select count(*) from information_schema.tables where table_schema='public'")
log "tables before: $before; dropping the public objects (extensions kept) and replaying in one transaction"
# Drop and replay share one transaction: a mid-replay error rolls the drop back and
# leaves the original data in place. Custom dumps are expanded to SQL so they use
# the same session as the drop.
{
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
  cat "$sql"
} | psql --single-transaction -v ON_ERROR_STOP=1 -q
after=$(psql -tAqc "select count(*) from information_schema.tables where table_schema='public'")
log "restore complete; tables after: $after"
# A module may ship post-restore.sh beside this script (planka: re-key its local admin to this install's email).
post="$(dirname "${BASH_SOURCE[0]}")/post-restore.sh"
if [ -f "$post" ]; then log "running post-restore.sh"; bash "$post"; fi
