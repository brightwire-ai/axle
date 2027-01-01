#!/usr/bin/env bash
# Live PostgreSQL restore of the hub chat script: quoted dump text restores, and a
# top-level transaction statement is refused before the database changes.
set -euo pipefail
CHART_DIR="$(cd "$(dirname "$0")/.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }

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
    if [ -x "$d/initdb" ] && [ -x "$d/psql" ] && [ -x "$d/pg_dump" ]; then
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
trap 'pg_ctl -D "$tmp/data" -m fast stop >/dev/null 2>&1 || true; rm -rf "$tmp"' EXIT
initdb -D "$tmp/data" --auth=trust >/dev/null
pg_ctl -D "$tmp/data" -o "-k $tmp -p 55439" -w start >/dev/null

app=chat_live
db=chat_live
psql -h "$tmp" -p 55439 -d postgres -v ON_ERROR_STOP=1 \
  -c "CREATE ROLE ${app} LOGIN NOSUPERUSER;" \
  -c "CREATE DATABASE ${db} OWNER ${app};" >/dev/null
psql -h "$tmp" -p 55439 -d "$db" -v ON_ERROR_STOP=1 \
  -c "CREATE TABLE keep_me(id int primary key, note text); INSERT INTO keep_me VALUES (1, 'original'); ALTER TABLE keep_me OWNER TO ${app};" >/dev/null

mkdir -p "$tmp/hooks" "$tmp/store"
cp "${CHART_DIR}/files/chat/restore.sh" "$tmp/hooks/restore.sh"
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
  cp "$2" "$tmp/store/$1"
  printf '%s  %s\n' "$(sha256sum "$tmp/store/$1" | cut -d' ' -f1)" "$1" > "$tmp/store/$1.sha256"
}
run_restore() {
  FAKE_STORE="$tmp/store" PGHOST="$tmp" PGPORT=55439 PGDATABASE="$db" PGUSER="$app" PGPASSWORD=x PGSSLMODE=disable \
    RESTORE_OBJECT="gs://bucket/$1" bash "$tmp/hooks/restore.sh"
}
kept() { psql -h "$tmp" -p 55439 -d "$db" -tAqc "select note from keep_me where id=1" 2>/dev/null || true; }

psql -h "$tmp" -p 55439 -d "$db" -v ON_ERROR_STOP=1 >/dev/null <<SQL
CREATE TABLE "it's"(id int primary key, body text);
INSERT INTO "it's" VALUES (1, 'COMMIT completed');
COMMENT ON TABLE "it's" IS 'line1
COMMIT;
line3';
ALTER TABLE "it's" OWNER TO ${app};
SQL
pg_dump -h "$tmp" -p 55439 -d "$db" --no-owner --no-privileges --format=plain | gzip > "$tmp/quoted.sql.gz"
put_store quoted.sql.gz "$tmp/quoted.sql.gz"
run_restore quoted.sql.gz >"$tmp/quoted.out" 2>&1 || { cat "$tmp/quoted.out"; fail "quoted identifier dump must restore"; }
got=$(psql -h "$tmp" -p 55439 -d "$db" -tAqc "select body from \"it's\" where id=1")
[ "$got" = "COMMIT completed" ] || fail "quoted identifier row missing: $got"

{
  printf '%s\n' '--' '-- PostgreSQL database dump' '--'
  printf '%s\n' 'commit;'
  printf '%s\n' '--' '-- PostgreSQL database dump complete' '--'
} | gzip > "$tmp/lower.sql.gz"
put_store lower.sql.gz "$tmp/lower.sql.gz"
! run_restore lower.sql.gz >"$tmp/lower.out" 2>&1 || fail "lower-case transaction statement must be refused"
[ "$(kept)" = original ] || fail "refused dump touched the database: $(cat "$tmp/lower.out")"
{
  printf '%s\n' '--' '-- PostgreSQL database dump' '--'
  printf '%s\n' 'RESET ALL;'
  printf '%s\n' '--' '-- PostgreSQL database dump complete' '--'
} | gzip > "$tmp/reset-all.sql.gz"
put_store reset-all.sql.gz "$tmp/reset-all.sql.gz"
! run_restore reset-all.sql.gz >"$tmp/reset-all.out" 2>&1 || fail "setting reset must be refused"
[ "$(kept)" = original ] || fail "refused setting reset touched the database: $(cat "$tmp/reset-all.out")"
awk 'index($0, "scan.awk") && index($0, "<<'\''AWK'\''") { grab=1; next } grab && $0 == "AWK" { exit } grab { print }' \
  "${CHART_DIR}/files/chat/restore.sh" > "$tmp/scan.awk"
PGHOST="$tmp" PGPORT=55439 python3 "${CHART_DIR}/../../modules/planka/chart/tests/restore_precheck_fuzz.py" "$tmp/scan.awk" \
  || fail "precheck fuzz disagreed with PostgreSQL"
echo "PASS: $(basename "$0")"
