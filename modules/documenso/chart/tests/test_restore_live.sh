#!/usr/bin/env bash
# Live PostgreSQL: a dump that fails mid-replay must roll back, and two overlapping
# restore-once hooks must restore the object once.
source "$(dirname "$0")/lib.sh"

if [ "$(id -u)" -eq 0 ]; then
  echo "SKIP: $(basename "$0") cannot initialize PostgreSQL as root"
  exit 0
fi

have_pg_bins() {
  command -v initdb >/dev/null 2>&1 \
    && command -v pg_ctl >/dev/null 2>&1 \
    && command -v psql >/dev/null 2>&1 \
    && command -v pg_dump >/dev/null 2>&1 \
    && command -v pg_restore >/dev/null 2>&1
}
if ! have_pg_bins; then
  for d in /usr/lib/postgresql/*/bin; do
    if [ -x "$d/initdb" ] && [ -x "$d/pg_ctl" ] && [ -x "$d/psql" ] && [ -x "$d/pg_dump" ] && [ -x "$d/pg_restore" ]; then
      PATH="$d:$PATH"
      export PATH
      break
    fi
  done
fi
if ! have_pg_bins; then
  if [ "${GITHUB_ACTIONS:-}" = "true" ]; then
    fail "PostgreSQL binaries not found"
  fi
  echo "SKIP: PostgreSQL binaries not installed"
  exit 0
fi

tmp=$(mktemp -d)
pg_ctl -D "$tmp/data" -m fast stop >/dev/null 2>&1 || true
trap 'pg_ctl -D "$tmp/data" -m fast stop >/dev/null 2>&1 || true; rm -rf "$tmp"' EXIT
initdb -D "$tmp/data" --auth=trust >/dev/null
pg_ctl -D "$tmp/data" -o "-k $tmp -p 55438" -w start >/dev/null

app=documenso_live
db=documenso_live
psql -h "$tmp" -p 55438 -d postgres -v ON_ERROR_STOP=1 \
  -c "CREATE ROLE ${app} LOGIN NOSUPERUSER;" \
  -c "CREATE DATABASE ${db} OWNER ${app};" >/dev/null
psql -h "$tmp" -p 55438 -d "$db" -v ON_ERROR_STOP=1 \
  -c "CREATE TABLE keep_me(id int primary key, note text); INSERT INTO keep_me VALUES (1, 'original'); ALTER TABLE keep_me OWNER TO ${app};" >/dev/null

mkdir -p "$tmp/hooks" "$tmp/store"
cp "${MODULE_DIR}/migrations/restore.sh" "$tmp/hooks/restore.sh"
cp "${MODULE_DIR}/migrations/restore-once.sh" "$tmp/hooks/restore-once.sh"
[ -f "${MODULE_DIR}/migrations/post-restore.sh" ] && cp "${MODULE_DIR}/migrations/post-restore.sh" "$tmp/hooks/post-restore.sh"
cat > "$tmp/hooks/axle-objects.sh" <<'EOF'
axle_objects() {
  case "$1" in
    get) [ -f "$FAKE_STORE/${2##*/}" ] || return 1; cp "$FAKE_STORE/${2##*/}" "$3" ;;
    stat) [ -f "$FAKE_STORE/${2##*/}" ] && echo 7 || true ;;
    put) cp "$3" "$FAKE_STORE/${2##*/}"; echo 42 ;;
  esac
}
EOF

put_store() {
  local name=$1
  cp "$2" "$tmp/store/$name"
  printf '%s  %s\n' "$(sha256sum "$tmp/store/$name" | cut -d' ' -f1)" "$name" > "$tmp/store/$name.sha256"
}

run_restore() {
  FAKE_STORE="$tmp/store" PGHOST="$tmp" PGPORT=55438 PGDATABASE="$db" PGUSER="$app" PGPASSWORD=x PGSSLMODE=disable \
    RESTORE_OBJECT="gs://bucket/$1" bash "$tmp/hooks/restore.sh"
}
run_once() {
  FAKE_STORE="$tmp/store" PGHOST="$tmp" PGPORT=55438 PGDATABASE="$db" PGUSER="$app" PGPASSWORD=x PGSSLMODE=disable \
    RESTORE_OBJECT="gs://bucket/$1" \
    bash "$tmp/hooks/restore-once.sh"
}
kept() { psql -h "$tmp" -p 55438 -d "$db" -tAqc "select note from keep_me where id=1" 2>/dev/null || true; }

# Mid-replay failure on a plain dump must leave the original row.
{
  printf '%s\n' '--' '-- PostgreSQL database dump' '--'
  printf '%s\n' 'CREATE TABLE public.partial_t (id int);'
  printf '%s\n' 'SELECT 1/0;'
  printf '%s\n' '--' '-- PostgreSQL database dump complete' '--'
} | gzip > "$tmp/plain-fail.sql.gz"
put_store plain-fail.sql.gz "$tmp/plain-fail.sql.gz"
! run_restore plain-fail.sql.gz >"$tmp/plain-fail.out" 2>&1 || fail "plain mid-replay dump must fail"
[ "$(kept)" = original ] || fail "plain mid-replay left original data missing: $(cat "$tmp/plain-fail.out")"
psql -h "$tmp" -p 55438 -d "$db" -tAqc "select 1 from information_schema.tables where table_name='partial_t'" | grep -q 1 \
  && fail "plain mid-replay left a partial table"

# Custom dump with flipped bytes that still lists must also roll back.
psql -h "$tmp" -p 55438 -d "$db" -v ON_ERROR_STOP=1 \
  -c "CREATE TABLE dump_src(id int primary key, note text); INSERT INTO dump_src VALUES (1, 'from-dump'); ALTER TABLE dump_src OWNER TO ${app};" >/dev/null
pg_dump -h "$tmp" -p 55438 -d "$db" --no-owner --no-privileges -Fc -f "$tmp/custom.dump"
pg_restore --list "$tmp/custom.dump" >/dev/null || fail "seed custom dump must list"
python3 - "$tmp/custom.dump" "$tmp/custom-bad.dump" <<'PY'
import sys
src, dst = sys.argv[1], sys.argv[2]
data = bytearray(open(src, "rb").read())
# Flip a few bytes near the end so the TOC still lists and the payload does not restore.
for i in range(1, 5):
    data[-i] ^= 0xFF
open(dst, "wb").write(data)
PY
gzip -c "$tmp/custom-bad.dump" > "$tmp/custom-bad.sql.gz"
if pg_restore --list "$tmp/custom-bad.dump" >/dev/null 2>&1; then
  put_store custom-bad.sql.gz "$tmp/custom-bad.sql.gz"
  ! run_restore custom-bad.sql.gz >"$tmp/custom-fail.out" 2>&1 || fail "corrupt custom dump must fail"
  [ "$(kept)" = original ] || fail "custom mid-replay left original data missing: $(cat "$tmp/custom-fail.out")"
else
  echo "note: flipped custom dump no longer lists; skipping custom rollback check"
fi
psql -h "$tmp" -p 55438 -d "$db" -v ON_ERROR_STOP=1 -c "DROP TABLE IF EXISTS dump_src;" >/dev/null

# COPY data that looks like a transaction command must still restore.
psql -h "$tmp" -p 55438 -d "$db" -v ON_ERROR_STOP=1 \
  -c "CREATE TABLE notes(body text); INSERT INTO notes VALUES ('COMMIT completed'); ALTER TABLE notes OWNER TO ${app};" >/dev/null
pg_dump -h "$tmp" -p 55438 -d "$db" --no-owner --no-privileges --format=plain \
  | grep -vE '^\\(un)?restrict ' | gzip > "$tmp/commit-text.sql.gz"
put_store commit-text.sql.gz "$tmp/commit-text.sql.gz"
run_restore commit-text.sql.gz >"$tmp/commit-text.out" 2>&1 || { cat "$tmp/commit-text.out"; fail "dump data containing COMMIT text must restore"; }
got=$(psql -h "$tmp" -p 55438 -d "$db" -tAqc "select body from notes")
[ "$got" = "COMMIT completed" ] || fail "restored notes row missing: $got"
[ "$(kept)" = original ] || fail "COMMIT-text restore lost the original keep_me row"
psql -h "$tmp" -p 55438 -d "$db" -v ON_ERROR_STOP=1 -c "DROP TABLE IF EXISTS notes;" >/dev/null

# A real top-level COMMIT must still be rejected before the database is touched.
{
  printf '%s\n' '--' '-- PostgreSQL database dump' '--'
  printf '%s\n' 'CREATE TABLE public.partial_t (id int);'
  printf '%s\n' 'COMMIT;'
  printf '%s\n' '--' '-- PostgreSQL database dump complete' '--'
} | gzip > "$tmp/commit-stmt.sql.gz"
put_store commit-stmt.sql.gz "$tmp/commit-stmt.sql.gz"
! run_restore commit-stmt.sql.gz >"$tmp/commit-stmt.out" 2>&1 || fail "dump with a COMMIT statement must be rejected"
grep -q 'transaction control' "$tmp/commit-stmt.out" || fail "rejection must name transaction control: $(cat "$tmp/commit-stmt.out")"
[ "$(kept)" = original ] || fail "rejected COMMIT dump touched the database: $(cat "$tmp/commit-stmt.out")"


# Quoted identifiers, multi-line comments, COPY data, and function bodies must restore.
psql -h "$tmp" -p 55438 -d "$db" -v ON_ERROR_STOP=1 >/dev/null <<SQL
CREATE TABLE "it's"(id int primary key, body text);
INSERT INTO "it's" VALUES (1, 'COMMIT completed');
COMMENT ON TABLE "it's" IS 'line1
COMMIT;
line3';
CREATE FUNCTION precheck_fn() RETURNS text LANGUAGE plpgsql AS \$\$
BEGIN
  RETURN 'COMMIT';
END;
\$\$;
ALTER TABLE "it's" OWNER TO ${app};
ALTER FUNCTION precheck_fn() OWNER TO ${app};
SQL
pg_dump -h "$tmp" -p 55438 -d "$db" --no-owner --no-privileges --format=plain | grep -vE '^\\(un)?restrict ' | gzip > "$tmp/quoted.sql.gz"
put_store quoted.sql.gz "$tmp/quoted.sql.gz"
run_restore quoted.sql.gz >"$tmp/quoted.out" 2>&1 || { cat "$tmp/quoted.out"; fail "quoted identifier dump must restore"; }
got=$(psql -h "$tmp" -p 55438 -d "$db" -tAqc "select body from \"it's\" where id=1")
[ "$got" = "COMMIT completed" ] || fail "quoted identifier row missing: $got"
pg_dump -h "$tmp" -p 55438 -d "$db" --no-owner --no-privileges -Fc | gzip > "$tmp/quoted-custom.sql.gz"
put_store quoted-custom.sql.gz "$tmp/quoted-custom.sql.gz"
run_restore quoted-custom.sql.gz >"$tmp/quoted-custom.out" 2>&1 || { cat "$tmp/quoted-custom.out"; fail "custom quoted identifier dump must restore"; }
psql -h "$tmp" -p 55438 -d "$db" -v ON_ERROR_STOP=1 -c "DROP FUNCTION IF EXISTS precheck_fn(); DROP TABLE IF EXISTS \"it's\";" >/dev/null

reject_live() {
  local name=$1 sql=$2
  {
    printf '%s\n' '--' '-- PostgreSQL database dump' '--'
    printf '%s\n' "$sql"
    printf '%s\n' '--' '-- PostgreSQL database dump complete' '--'
  } | gzip > "$tmp/$name"
  put_store "$name" "$tmp/$name"
  ! run_restore "$name" >"$tmp/$name.out" 2>&1 || fail "$name must be refused"
  [ "$(kept)" = original ] || fail "$name touched the database: $(cat "$tmp/$name.out")"
}
reject_live lower.sql.gz 'commit;'
reject_live end.sql.gz 'END;'
reject_live endtxn.sql.gz 'END TRANSACTION;'
reject_live block.sql.gz '/* c */ COMMIT;'
reject_live second.sql.gz 'SELECT 1; COMMIT;'
reject_live meta.sql.gz '\echo hi'
reject_live midline.sql.gz 'SELECT 1; \! touch /tmp/axle-restore-meta-ran'
reject_live scs-off.sql.gz 'SET standard_conforming_strings = off;'
reject_live reset-scs.sql.gz 'RESET standard_conforming_strings;'
reject_live reset-all.sql.gz 'RESET ALL;'
reject_live set-default.sql.gz 'SET standard_conforming_strings TO DEFAULT;'
reject_live set-local.sql.gz 'SET LOCAL standard_conforming_strings = on;'
reject_live set-session.sql.gz 'SET SESSION standard_conforming_strings = off;'
reject_live set-quoted.sql.gz 'SET "standard_conforming_strings" = off;'
reject_live set-comment.sql.gz 'SET /*c*/ standard_conforming_strings = off;'
reject_live set-config.sql.gz $'SELECT set_config(\'standard_conforming_strings\', \'off\', false);'
reject_live set-config-dyn.sql.gz $'SELECT set_config(name, \'off\', false);'
reject_live alter-scs.sql.gz 'ALTER ROLE app SET standard_conforming_strings = off;'
reject_live leftover-guard.sql.gz $'SELECT 1;\n\\unrestrict abc\nCOMMIT;'

# Guarded and sanitized dumps, including SQL-standard routine bodies, must restore.
psql -h "$tmp" -p 55438 -d "$db" -v ON_ERROR_STOP=1 \
  -c "CREATE FUNCTION add1(x int) RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT x + 1; END; ALTER FUNCTION add1(int) OWNER TO ${app};" >/dev/null
pg_dump -h "$tmp" -p 55438 -d "$db" --no-owner --no-privileges --format=plain | grep -vE '^\\(un)?restrict ' | gzip > "$tmp/atomic.sql.gz"
put_store atomic.sql.gz "$tmp/atomic.sql.gz"
run_restore atomic.sql.gz >"$tmp/atomic.out" 2>&1 || { cat "$tmp/atomic.out"; fail "guarded plain dump with a SQL-standard routine must restore"; }
pg_dump -h "$tmp" -p 55438 -d "$db" --no-owner --no-privileges --inserts --format=plain \
  | grep -vE '^\\(un)?restrict ' | gzip > "$tmp/atomic-inserts.sql.gz"
put_store atomic-inserts.sql.gz "$tmp/atomic-inserts.sql.gz"
run_restore atomic-inserts.sql.gz >"$tmp/atomic-inserts.out" 2>&1 || { cat "$tmp/atomic-inserts.out"; fail "sanitized inserts dump with a SQL-standard routine must restore"; }
pg_dump -h "$tmp" -p 55438 -d "$db" --no-owner --no-privileges -Fc | gzip > "$tmp/atomic-custom.sql.gz"
put_store atomic-custom.sql.gz "$tmp/atomic-custom.sql.gz"
run_restore atomic-custom.sql.gz >"$tmp/atomic-custom.out" 2>&1 || { cat "$tmp/atomic-custom.out"; fail "custom dump with a SQL-standard routine must restore"; }
got=$(psql -h "$tmp" -p 55438 -d "$db" -tAqc "select add1(1)")
[ "$got" = 2 ] || fail "SQL-standard routine missing after restore: $got"
psql -h "$tmp" -p 55438 -d "$db" -v ON_ERROR_STOP=1 -c "DROP FUNCTION IF EXISTS add1(int);" >/dev/null
[ ! -e /tmp/axle-restore-meta-ran ] || fail "mid-line client command ran"

# Escaped strings and a stored guard-looking line must restore unchanged.
psql -h "$tmp" -p 55438 -d "$db" -v ON_ERROR_STOP=1 >/dev/null <<SQL
CREATE TABLE escape_t(body text);
INSERT INTO escape_t VALUES (E'foo\\'bar'), (E'foo\\\\');
INSERT INTO escape_t VALUES ('hello
\\restrict abc
world');
ALTER TABLE escape_t OWNER TO ${app};
SQL
pg_dump -h "$tmp" -p 55438 -d "$db" --no-owner --no-privileges --format=plain | grep -vE '^\\(un)?restrict ' | gzip > "$tmp/escape.sql.gz"
put_store escape.sql.gz "$tmp/escape.sql.gz"
run_restore escape.sql.gz >"$tmp/escape.out" 2>&1 || { cat "$tmp/escape.out"; fail "escaped-string dump must restore"; }
got=$(psql -h "$tmp" -p 55438 -d "$db" -tAqc "select count(*) from escape_t where body like '%' || chr(92) || 'restrict abc' || '%'")
[ "$got" = 1 ] || fail "stored guard-looking line changed: $got"
psql -h "$tmp" -p 55438 -d "$db" -v ON_ERROR_STOP=1 -c "DROP TABLE escape_t;" >/dev/null

awk 'index($0, "scan.awk") && index($0, "<<'\''AWK'\''") { grab=1; next } grab && $0 == "AWK" { exit } grab { print }' \
  "${MODULE_DIR}/migrations/restore.sh" > "$tmp/scan.awk"
PGHOST="$tmp" PGPORT=55438 python3 "${REPO_DIR}/modules/planka/chart/tests/restore_precheck_fuzz.py" "$tmp/scan.awk" \
  || fail "precheck fuzz disagreed with PostgreSQL"

# Concurrent restore-once runs restore the object once.
{
  printf '%s\n' '--' '-- PostgreSQL database dump' '--'
  printf '%s\n' 'CREATE TABLE public.restored_ok (id int);'
  printf '%s\n' 'SELECT pg_sleep(2);'
  printf '%s\n' '--' '-- PostgreSQL database dump complete' '--'
} | gzip > "$tmp/ok.sql.gz"
put_store ok.sql.gz "$tmp/ok.sql.gz"
run_once ok.sql.gz >"$tmp/once-a.out" 2>&1 &
pid_a=$!
run_once ok.sql.gz >"$tmp/once-b.out" 2>&1 &
pid_b=$!
wait "$pid_a"; rc_a=$?
wait "$pid_b"; rc_b=$?
[ "$rc_a" = 0 ] && [ "$rc_b" = 0 ] || fail "concurrent restore-once failed: $(cat "$tmp/once-a.out") $(cat "$tmp/once-b.out")"
restores=$(grep -c 'restore complete' "$tmp/once-a.out" "$tmp/once-b.out" | awk -F: '{s+=$2} END {print s+0}')
skips=$(grep -c 'already restored' "$tmp/once-a.out" "$tmp/once-b.out" | awk -F: '{s+=$2} END {print s+0}')
[ "$restores" = 1 ] || fail "expected one restore, got $restores ($(cat "$tmp/once-a.out") $(cat "$tmp/once-b.out"))"
[ "$skips" = 1 ] || fail "expected one skip after the lock, got $skips"
pass
