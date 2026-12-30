#!/usr/bin/env bash
# End-to-end PostgreSQL tests for migrate.sh, backup.sh, and restore.sh stage completion markers.
source "$(dirname "$0")/lib.sh"

if [ "$(id -u)" -eq 0 ]; then
  echo "SKIP: $(basename "$0") cannot initialize PostgreSQL as root"
  exit 0
fi

have_pg_bins() {
  command -v initdb >/dev/null 2>&1 \
    && command -v pg_ctl >/dev/null 2>&1 \
    && command -v psql >/dev/null 2>&1 \
    && command -v pg_dump >/dev/null 2>&1
}

if ! have_pg_bins; then
  pg_dirs=()
  for d in /usr/lib/postgresql/*/bin; do
    if [ -d "$d" ]; then
      pg_dirs+=("$d")
    fi
  done
  if [ "${#pg_dirs[@]}" -gt 0 ]; then
    while IFS= read -r d; do
      if [ -x "$d/initdb" ] && [ -x "$d/pg_ctl" ] && [ -x "$d/psql" ] && [ -x "$d/pg_dump" ]; then
        PATH="$d:$PATH"
        export PATH
        break
      fi
    done < <(printf '%s\n' "${pg_dirs[@]}" | sort -Vr)
  fi
fi

if ! have_pg_bins; then
  if [ "${GITHUB_ACTIONS:-}" = "true" ]; then
    fail "PostgreSQL binaries (initdb, pg_ctl, psql, pg_dump) not found on PATH or /usr/lib/postgresql/*/bin"
  fi
  echo "SKIP: PostgreSQL binaries (initdb, pg_ctl, psql, pg_dump) not installed"
  exit 0
fi

tmp=$(mktemp -d)
pg_data="$tmp/pgdata"
pg_sock="$tmp/s"
pg_port=5432
pg_started=0

cleanup() {
  if [ "$pg_started" = "1" ]; then
    pg_ctl -D "$pg_data" -m fast stop >/dev/null 2>&1 || true
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT

mkdir -p "$pg_sock" "$tmp/bin" "$tmp/app" "$tmp/scripts" "$tmp/work" "$tmp/objects"

initdb -D "$pg_data" -U pgadmin --auth=trust --encoding=UTF8 --no-sync >"$tmp/initdb.log" 2>&1 \
  || fail "initdb failed: $(cat "$tmp/initdb.log")"
cat >> "$pg_data/postgresql.conf" <<EOF
listen_addresses = ''
unix_socket_directories = '$pg_sock'
port = $pg_port
EOF
pg_ctl -D "$pg_data" -l "$tmp/pg.log" start >"$tmp/pgctl.log" 2>&1 \
  || fail "pg_ctl start failed: $(cat "$tmp/pgctl.log"; cat "$tmp/pg.log")"
pg_started=1

app_user="twenty_app"
app_pass="testpass"

psql_admin() {
  local db=$1
  shift
  PGHOST="$pg_sock" PGPORT="$pg_port" PGUSER="pgadmin" PGSSLMODE="disable" \
    psql -v ON_ERROR_STOP=1 -d "$db" "$@"
}

psql_app() {
  local db=$1
  shift
  PGHOST="$pg_sock" PGPORT="$pg_port" PGUSER="$app_user" PGPASSWORD="$app_pass" PGSSLMODE="disable" \
    psql -v ON_ERROR_STOP=1 -d "$db" "$@"
}

db_url() {
  printf 'postgresql://%s:%s@/%s?host=%s&port=%s&sslmode=disable' \
    "$app_user" "$app_pass" "$1" "$pg_sock" "$pg_port"
}

psql_admin postgres -q -c "CREATE ROLE ${app_user} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${app_pass}';"
assert_eq "$(psql_admin postgres -tAc "SELECT rolsuper FROM pg_roles WHERE rolname = '${app_user}'")" "f" \
  "role ${app_user} must be a non-superuser"

create_app_db() {
  local db=$1
  psql_admin postgres -q -c "CREATE DATABASE \"${db}\" OWNER ${app_user};"
  psql_admin "$db" -q -c "ALTER SCHEMA public OWNER TO ${app_user};"
}

# Copy the real hook scripts with only fixed container paths substituted.
sed "s|^cd /app/packages/twenty-server$|cd \"$tmp/app\"|" \
  "${MODULE_DIR}/migrations/migrate.sh" > "$tmp/scripts/migrate.sh"
grep -Fq "cd \"$tmp/app\"" "$tmp/scripts/migrate.sh" || fail "could not substitute cd target in migrate.sh"

sed "s|/tmp/dump\.sql\.gz|$tmp/work/dump.sql.gz|g" \
  "${MODULE_DIR}/migrations/backup.sh" > "$tmp/scripts/backup.sh"
grep -Fq "$tmp/work/dump.sql.gz" "$tmp/scripts/backup.sh" || fail "could not substitute dump path in backup.sh"

sed "s|/tmp/restore\.sql\.gz|$tmp/work/restore.sql.gz|g" \
  "${MODULE_DIR}/migrations/restore.sh" > "$tmp/scripts/restore.sh"
grep -Fq "$tmp/work/restore.sql.gz" "$tmp/scripts/restore.sh" || fail "could not substitute restore path in restore.sh"

# Local-directory stub of axle-objects.sh used by backup.sh and restore.sh.
cat > "$tmp/scripts/axle-objects.sh" <<'STUB'
# shellcheck shell=bash
axle_objects_join() {
  local base=${1%/} key=${2#/}
  case "$base" in *://*) ;; *) base="gs://$base" ;; esac
  printf '%s/%s' "$base" "$key"
}

_stub_obj_path() {
  local url=$1
  case "$url" in
    gs://*) printf '%s/%s' "${STUB_OBJECTS_DIR:?}" "${url#gs://}" ;;
    az://*) printf '%s/%s' "${STUB_OBJECTS_DIR:?}" "${url#az://}" ;;
    *) echo "stub objects: invalid url: $url" >&2; return 1 ;;
  esac
}

axle_objects() {
  local cmd=${1:-} url=${2:-} p
  p=$(_stub_obj_path "$url") || return 1
  case "$cmd" in
    put)
      local src=${3:?}
      mkdir -p "$(dirname "$p")"
      cp "$src" "$p"
      printf '1'
      ;;
    get)
      local dst=${3:?}
      [ -f "$p" ] || { echo "stub objects: not found: $url" >&2; return 1; }
      cp "$p" "$dst"
      ;;
    stat)
      if [ -f "$p" ]; then
        printf '1'
      fi
      ;;
    *)
      echo "stub objects: unsupported command: $cmd" >&2
      return 2
      ;;
  esac
}
STUB

# Stub yarn only: fake Twenty storing its version inside the real PostgreSQL "core" schema.
cat > "$tmp/bin/yarn" <<'STUB'
#!/bin/sh
set -eu
img="${APP_VERSION#v}"

ver_ge() {
  awk -v a="$1" -v b="$2" 'BEGIN {
    split(a, x, "."); split(b, y, ".");
    for (i = 1; i <= 3; i++) {
      if (x[i] + 0 > y[i] + 0) exit 0;
      if (x[i] + 0 < y[i] + 0) exit 1;
    }
    exit 0;
  }'
}

case "$*" in
  "database:init:prod")
    psql -v ON_ERROR_STOP=1 -q "$PG_DATABASE_URL" <<SQL
CREATE SCHEMA IF NOT EXISTS core;
CREATE TABLE IF NOT EXISTS core.fake_twenty_state (
  id integer PRIMARY KEY CHECK (id = 1),
  version text NOT NULL
);
INSERT INTO core.fake_twenty_state (id, version)
VALUES (1, '$img')
ON CONFLICT (id) DO NOTHING;
SQL
    ;;
  "command:prod cache:flush")
    exit 0
    ;;
  "command:prod upgrade:status")
    stored=$(psql -v ON_ERROR_STOP=1 -tAc "SELECT version FROM core.fake_twenty_state WHERE id = 1" "$PG_DATABASE_URL")
    [ -n "$stored" ] || { printf 'fake twenty: missing state row\n' >&2; exit 1; }
    inferred="$stored"
    # Mimic upstream zero-workspace behavior: a 2.24.0 database reports 2.23.0 on 2.35.0+.
    if [ "$stored" = "2.24.0" ] && ver_ge "$img" "2.35.0"; then
      inferred="2.23.0"
    fi
    printf '\n\033[1mAPP_VERSION: %s\033[0m\n\n' "$img"
    printf '\033[1mInstance\033[0m\n'
    printf '  Inferred version: %s\n' "$inferred"
    if [ "$stored" = "$img" ]; then
      printf '  Status:           \033[32mUp to date\033[0m\n\n'
      printf '\033[1mWorkspace\033[0m\n'
      printf '  \033[2mNo provisioned workspaces found\033[0m\n\n'
      printf '\033[1mSummary\033[0m\n'
      printf '  Instance: \033[32mUp to date\033[0m\n'
      printf '  No workspaces\n'
    else
      printf '  Status:           \033[33mBehind\033[0m\n\n'
      printf '\033[1mWorkspace\033[0m\n'
      printf '  \033[2mNo provisioned workspaces found\033[0m\n\n'
      printf '\033[1mSummary\033[0m\n'
      printf '  Instance: \033[33mBehind\033[0m\n'
      printf '  No workspaces\n'
    fi
    printf '\nConnection terminated unexpectedly\n'
    ;;
  "command:prod upgrade")
    if [ "${FAKE_UPGRADE_FAIL:-0}" = "1" ]; then
      printf 'fake twenty: simulated upgrade failure\n' >&2
      exit 1
    fi
    psql -v ON_ERROR_STOP=1 -q "$PG_DATABASE_URL" \
      -c "UPDATE core.fake_twenty_state SET version = '$img' WHERE id = 1;"
    ;;
  *)
    printf 'fake twenty: unexpected yarn args: %s\n' "$*" >&2
    exit 99
    ;;
esac
STUB
chmod +x "$tmp/bin/yarn"

run_migrate() {
  local db=$1 app_ver=$2
  shift 2
  local rc=0
  PATH="$tmp/bin:$PATH" \
    PG_DATABASE_URL="$(db_url "$db")" \
    APP_VERSION="$app_ver" \
    sh "$tmp/scripts/migrate.sh" "$@" > "$tmp/out.txt" 2>&1 || rc=$?
  return "$rc"
}

run_backup() {
  local db=$1 mod_ver=$2 prefix=$3
  local rc=0
  PGHOST="$pg_sock" \
    PGPORT="$pg_port" \
    PGDATABASE="$db" \
    PGUSER="$app_user" \
    PGPASSWORD="$app_pass" \
    PGSSLMODE="disable" \
    BACKUP_BUCKET="test-bucket" \
    BACKUP_PREFIX="$prefix" \
    MODULE_VERSION="$mod_ver" \
    STUB_OBJECTS_DIR="$tmp/objects" \
    bash "$tmp/scripts/backup.sh" > "$tmp/backup.txt" 2>&1 || rc=$?
  return "$rc"
}

run_restore() {
  local db=$1 obj_url=$2
  local rc=0
  PGHOST="$pg_sock" \
    PGPORT="$pg_port" \
    PGDATABASE="$db" \
    PGUSER="$app_user" \
    PGPASSWORD="$app_pass" \
    PGSSLMODE="disable" \
    RESTORE_OBJECT="$obj_url" \
    RESTORE_REQUIRE_SHA256="true" \
    STUB_OBJECTS_DIR="$tmp/objects" \
    bash "$tmp/scripts/restore.sh" > "$tmp/restore.txt" 2>&1 || rc=$?
  return "$rc"
}

schema_exists() {
  psql_app "$1" -tAc "SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = '$2')"
}

state_version() {
  psql_app "$1" -tAc "SELECT version FROM core.fake_twenty_state WHERE id = 1"
}

marker_count() {
  psql_app "$1" -tAc "SELECT count(*) FROM axle_migrate.completed_stage WHERE version = '$2'"
}

all_markers() {
  psql_app "$1" -tAc "SELECT string_agg(version, ',' ORDER BY version) FROM axle_migrate.completed_stage"
}

# 1. Fresh install creates core and records a completion marker as the non-superuser role.
create_app_db twenty_fresh
assert_eq "$(psql_app twenty_fresh -tAc "SELECT current_setting('is_superuser')")" "off" \
  "hook connection must run as non-superuser"
rc=0; run_migrate twenty_fresh "v2.73.0" || rc=$?
assert_eq "$rc" 0 "fresh install to v2.73.0 must succeed (output: $(cat "$tmp/out.txt"))"
assert_eq "$(schema_exists twenty_fresh core)" "t" "fresh install must create core schema"
assert_eq "$(state_version twenty_fresh)" "2.73.0" "fresh install must record state version 2.73.0"
assert_eq "$(schema_exists twenty_fresh axle_migrate)" "t" "fresh install must create axle_migrate schema"
assert_eq "$(marker_count twenty_fresh 2.73.0)" "1" "fresh install must record 2.73.0 completion marker"

# 2. Existing 2.15.0 DB: direct 2.15.0 -> 2.73.0 is refused and state is unchanged.
create_app_db twenty_main
psql_app twenty_main -q <<'SQL'
CREATE SCHEMA core;
CREATE TABLE core.fake_twenty_state (
  id integer PRIMARY KEY CHECK (id = 1),
  version text NOT NULL
);
INSERT INTO core.fake_twenty_state (id, version) VALUES (1, '2.15.0');
SQL

rc=0; run_migrate twenty_main "v2.73.0" || rc=$?
assert_eq "$rc" 1 "direct 2.15.0 -> 2.73.0 must exit 1"
assert_grep '2\.15\.0' "$tmp/out.txt" "direct skip error names DB version"
assert_grep '2\.73\.0' "$tmp/out.txt" "direct skip error names image version"
assert_grep 'v2\.24\.0' "$tmp/out.txt" "direct skip error names v2.24.0"
assert_eq "$(state_version twenty_main)" "2.15.0" "refused direct jump must leave state unchanged"
assert_eq "$(schema_exists twenty_main axle_migrate)" "f" "refused direct jump must not create axle_migrate"

# 3. Take a backup with backup.sh before 2.24.0.
rc=0; run_backup twenty_main "v2.15.0" "spoke-test/modules/twenty/pre-224" || rc=$?
assert_eq "$rc" 0 "pre-2.24.0 backup.sh must succeed (output: $(cat "$tmp/backup.txt"))"
pre_backup_url=$(python3 - "$tmp/backup.txt" <<'PY'
import json, pathlib, sys
lines = [l for l in pathlib.Path(sys.argv[1]).read_text().splitlines() if l.strip()]
print(json.loads(lines[-1])["object"])
PY
)
[ -n "$pre_backup_url" ] || fail "backup.sh did not emit an object URL"

# 4. Run 2.24.0 and assert the marker row exists.
rc=0; run_migrate twenty_main "v2.24.0" || rc=$?
assert_eq "$rc" 0 "2.15.0 -> 2.24.0 must succeed (output: $(cat "$tmp/out.txt"))"
assert_eq "$(state_version twenty_main)" "2.24.0" "2.24.0 upgrade must advance state to 2.24.0"
assert_eq "$(marker_count twenty_main 2.24.0)" "1" "2.24.0 upgrade must record completion marker"
marker_ts_before=$(psql_app twenty_main -tAc "SELECT completed_at FROM axle_migrate.completed_stage WHERE version = '2.24.0'")
[ -n "$marker_ts_before" ] || fail "completed_at must be populated"

# 5. Re-running 2.24.0 is idempotent.
rc=0; run_migrate twenty_main "v2.24.0" || rc=$?
assert_eq "$rc" 0 "re-run of v2.24.0 must succeed idempotently (output: $(cat "$tmp/out.txt"))"
assert_eq "$(all_markers twenty_main)" "2.24.0" "idempotent re-run must keep exact single 2.24.0 marker"
marker_ts_after=$(psql_app twenty_main -tAc "SELECT completed_at FROM axle_migrate.completed_stage WHERE version = '2.24.0'")
assert_eq "$marker_ts_after" "$marker_ts_before" "idempotent re-run must preserve original completed_at (ON CONFLICT DO NOTHING)"

# Take a backup after 2.24.0 completes so we can verify restoring it brings the marker back.
rc=0; run_backup twenty_main "v2.24.0" "spoke-test/modules/twenty/post-224" || rc=$?
assert_eq "$rc" 0 "post-2.24.0 backup.sh must succeed (output: $(cat "$tmp/backup.txt"))"
post_backup_url=$(python3 - "$tmp/backup.txt" <<'PY'
import json, pathlib, sys
lines = [l for l in pathlib.Path(sys.argv[1]).read_text().splitlines() if l.strip()]
print(json.loads(lines[-1])["object"])
PY
)
[ -n "$post_backup_url" ] || fail "post-2.24.0 backup.sh did not emit an object URL"

# 6. A failed upgrade writes no marker.
rc=0; FAKE_UPGRADE_FAIL=1 run_migrate twenty_main "v2.35.0" || rc=$?
assert_eq "$rc" 1 "failed v2.35.0 upgrade must exit non-zero"
assert_eq "$(state_version twenty_main)" "2.24.0" "failed upgrade must leave state at 2.24.0"
assert_eq "$(all_markers twenty_main)" "2.24.0" "failed upgrade must not record a 2.35.0 marker"

# 7. On a copy of the database, 2.35.0 succeeds via the 2.24.0 completion marker.
psql_admin postgres -q -c "CREATE DATABASE twenty_copy WITH TEMPLATE twenty_main OWNER ${app_user};"
rc=0; run_migrate twenty_copy "v2.35.0" || rc=$?
assert_eq "$rc" 0 "v2.35.0 on copy must succeed via 2.24.0 marker (output: $(cat "$tmp/out.txt"))"
assert_grep 'database last migrated by Twenty 2\.23\.0' "$tmp/out.txt" \
  "fake Twenty must report 2.23.0 for 2.24.0 DB under v2.35.0 image"
assert_grep 'completion marker.*2\.24\.0' "$tmp/out.txt" "migrate.sh must log use of 2.24.0 marker"
assert_eq "$(state_version twenty_copy)" "2.35.0" "v2.35.0 upgrade must advance copy state to 2.35.0"
assert_eq "$(all_markers twenty_copy)" "2.24.0,2.35.0" "v2.35.0 upgrade must record 2.35.0 marker"

# 8. Restore the pre-marker backup: axle_migrate schema is gone and 2.35.0 fails closed naming v2.24.0.
rc=0; run_restore twenty_copy "$pre_backup_url" || rc=$?
assert_eq "$rc" 0 "restore.sh with pre-marker backup must succeed (output: $(cat "$tmp/restore.txt"))"
assert_eq "$(schema_exists twenty_copy axle_migrate)" "f" \
  "restore.sh with pre-marker backup must drop axle_migrate schema"
assert_eq "$(state_version twenty_copy)" "2.15.0" "pre-marker restore must revert state to 2.15.0"

rc=0; run_migrate twenty_copy "v2.35.0" || rc=$?
assert_eq "$rc" 1 "v2.35.0 after pre-marker restore must fail closed"
assert_grep 'v2\.24\.0' "$tmp/out.txt" "v2.35.0 refusal after pre-marker restore must name v2.24.0"
assert_grep 'no completion marker' "$tmp/out.txt" "v2.35.0 refusal must explain missing completion marker"
assert_eq "$(state_version twenty_copy)" "2.15.0" "refused v2.35.0 must leave restored state unchanged"
assert_eq "$(schema_exists twenty_copy axle_migrate)" "f" "refused v2.35.0 must not create axle_migrate"

# 9. Restoring a backup taken after 2.24.0 brings the marker back (and 2.35.0 succeeds again).
rc=0; run_restore twenty_copy "$post_backup_url" || rc=$?
assert_eq "$rc" 0 "restore.sh with post-2.24.0 backup must succeed (output: $(cat "$tmp/restore.txt"))"
assert_eq "$(schema_exists twenty_copy axle_migrate)" "t" \
  "post-2.24.0 restore must recreate axle_migrate schema"
assert_eq "$(all_markers twenty_copy)" "2.24.0" \
  "post-2.24.0 restore must bring back the 2.24.0 completion marker"
assert_eq "$(state_version twenty_copy)" "2.24.0" "post-2.24.0 restore must restore state to 2.24.0"

rc=0; run_migrate twenty_copy "v2.35.0" || rc=$?
assert_eq "$rc" 0 "v2.35.0 must succeed after restoring post-2.24.0 backup (output: $(cat "$tmp/out.txt"))"
assert_eq "$(state_version twenty_copy)" "2.35.0" "v2.35.0 after post-2.24.0 restore must reach 2.35.0"
assert_eq "$(all_markers twenty_copy)" "2.24.0,2.35.0" "v2.35.0 after post-2.24.0 restore must record 2.35.0"

# 10. Marker table CHECK constraint and read-side validation reject non-X.Y.Z rows.
for bad_marker in "2.24.0-rc.1" "2.24.0+build.1" "v2.24.0"; do
  rc=0
  psql_app twenty_copy -q -c "INSERT INTO axle_migrate.completed_stage (version) VALUES ('${bad_marker}');" >/dev/null 2>&1 || rc=$?
  [ "$rc" -ne 0 ] || fail "CHECK constraint on axle_migrate.completed_stage must reject '${bad_marker}'"
done

# Even on a pre-existing table without the CHECK constraint, read-side validation fails closed.
create_app_db twenty_bad_marker
psql_app twenty_bad_marker -q <<'SQL'
CREATE SCHEMA core;
CREATE TABLE core.fake_twenty_state (
  id integer PRIMARY KEY CHECK (id = 1),
  version text NOT NULL
);
INSERT INTO core.fake_twenty_state (id, version) VALUES (1, '2.23.0');
CREATE SCHEMA axle_migrate;
CREATE TABLE axle_migrate.completed_stage (
  version text PRIMARY KEY,
  completed_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO axle_migrate.completed_stage (version) VALUES ('2.24.0'), ('2.24.0-rc.1');
SQL

rc=0; run_migrate twenty_bad_marker "v2.35.0" || rc=$?
assert_eq "$rc" 1 "prerelease marker row in unconstrained table must fail closed"
assert_grep 'ERROR:' "$tmp/out.txt" "prerelease marker row failure must log ERROR"
assert_grep '2\.24\.0-rc\.1' "$tmp/out.txt" "prerelease marker row failure must name offending version"
assert_eq "$(state_version twenty_bad_marker)" "2.23.0" "refused run must leave state unchanged"

echo "postgres e2e ok ($(psql --version), role ${app_user})"
pass
