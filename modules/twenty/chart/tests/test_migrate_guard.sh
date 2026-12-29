#!/usr/bin/env bash
# Behavioral and contract tests for the Twenty migration hook staged-upgrade guard.
source "$(dirname "$0")/lib.sh"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/app"

# Copy migrate.sh with the container workdir substituted so we execute the real POSIX sh script.
sed "s|^cd /app/packages/twenty-server$|cd \"$tmp/app\"|" "${MODULE_DIR}/migrations/migrate.sh" > "$tmp/migrate.sh"
grep -Fq "cd \"$tmp/app\"" "$tmp/migrate.sh" || fail "could not substitute cd target in migrate.sh"

cat > "$tmp/bin/psql" <<'STUB'
#!/bin/sh
set -eu
on_error_stop=0
sql=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -v)
      shift
      [ "${1:-}" = "ON_ERROR_STOP=1" ] && on_error_stop=1
      shift
      ;;
    -vON_ERROR_STOP=1)
      on_error_stop=1
      shift
      ;;
    -c|-tAc|-tAqc)
      shift
      sql=${1:-}
      shift
      ;;
    -q|-t|-A|-tA|-tAq)
      shift
      ;;
    postgres://*|postgresql://*)
      shift
      ;;
    *)
      printf 'unexpected psql arg: %s\n' "$1" >&2
      exit 97
      ;;
  esac
done
if [ -z "$sql" ]; then
  sql=$(cat)
fi

case "$sql" in
  *"information_schema.schemata"*"schema_name = 'core'"*)
    printf 'has_core\n' >> "$STUB_PSQL_LOG"
    if [ "${STUB_FAIL_HAS_CORE:-0}" = "1" ]; then
      printf 'psql: simulated has_core error\n' >&2
      exit 2
    fi
    printf '%s\n' "${STUB_HAS_CORE:-t}"
    ;;
  *"to_regclass('axle_migrate.completed_stage')"*)
    printf 'to_regclass\n' >> "$STUB_PSQL_LOG"
    if [ "${STUB_FAIL_MARKER_REGCLASS:-0}" = "1" ]; then
      printf 'psql: simulated to_regclass error\n' >&2
      exit 2
    fi
    if [ -f "$STUB_MARKER_DB" ]; then
      printf 't\n'
    else
      printf 'f\n'
    fi
    ;;
  *"FROM axle_migrate.completed_stage WHERE version IS NULL OR version !~ '^[0-9]+[.][0-9]+[.][0-9]+$'"*)
    printf 'validate_markers\n' >> "$STUB_PSQL_LOG"
    if [ "${STUB_FAIL_MARKER_VALIDATE:-0}" = "1" ]; then
      printf 'psql: simulated marker validation error\n' >&2
      exit 2
    fi
    if [ ! -f "$STUB_MARKER_DB" ]; then
      printf 'ERROR: relation "axle_migrate.completed_stage" does not exist\n' >&2
      exit 1
    fi
    while IFS= read -r line; do
      if ! printf '%s\n' "$line" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+$'; then
        printf 'bad:%s\n' "$line"
        exit 0
      fi
    done < "$STUB_MARKER_DB"
    ;;
  *"FROM axle_migrate.completed_stage WHERE version = '"*)
    ver=$(printf '%s\n' "$sql" | sed -n "s/.*WHERE version = '\([^']*\)'.*/\1/p")
    printf 'read_marker:%s\n' "$ver" >> "$STUB_PSQL_LOG"
    if [ "${STUB_FAIL_MARKER_READ:-0}" = "1" ]; then
      printf 'psql: simulated marker read error\n' >&2
      exit 2
    fi
    if [ ! -f "$STUB_MARKER_DB" ]; then
      printf 'ERROR: relation "axle_migrate.completed_stage" does not exist\n' >&2
      exit 1
    fi
    if grep -Fxq "$ver" "$STUB_MARKER_DB"; then
      printf 't\n'
    else
      printf 'f\n'
    fi
    ;;
  *"CREATE SCHEMA IF NOT EXISTS axle_migrate;"*"CREATE TABLE IF NOT EXISTS axle_migrate.completed_stage"*"INSERT INTO axle_migrate.completed_stage (version)"*"ON CONFLICT (version) DO NOTHING;"*)
    if [ "$on_error_stop" != "1" ]; then
      printf 'psql stub: marker write must set -v ON_ERROR_STOP=1\n' >&2
      exit 98
    fi
    ver=$(printf '%s\n' "$sql" | sed -n "s/.*VALUES ('\([^']*\)').*/\1/p")
    printf 'write_marker:%s\n' "$ver" >> "$STUB_PSQL_LOG"
    if [ "${STUB_FAIL_MARKER_WRITE:-0}" = "1" ]; then
      printf 'psql: simulated marker write error\n' >&2
      exit 3
    fi
    case "$ver" in
      ""|*[!0-9.]*)
        printf 'psql stub: non-semver version interpolated: %s\n' "$ver" >&2
        exit 96
        ;;
    esac
    if [ ! -f "$STUB_MARKER_DB" ]; then
      : > "$STUB_MARKER_DB"
    fi
    if ! grep -Fxq "$ver" "$STUB_MARKER_DB"; then
      printf '%s\n' "$ver" >> "$STUB_MARKER_DB"
    fi
    ;;
  *)
    printf 'unexpected psql sql: %s\n' "$sql" >&2
    exit 99
    ;;
esac
STUB
chmod +x "$tmp/bin/psql"

cat > "$tmp/bin/yarn" <<'STUB'
#!/bin/sh
set -eu
printf '%s\n' "$*" >> "$STUB_YARN_LOG"
case "$*" in
  "database:init:prod")
    exit 0
    ;;
  "command:prod cache:flush")
    exit 0
    ;;
  "command:prod upgrade:status")
    if [ -f "$STUB_UPGRADED_FILE" ]; then
      ver="${APP_VERSION#v}"
      if [ "${STUB_AFTER_NO_SUMMARY:-0}" = "1" ]; then
        printf '\nAPP_VERSION: %s\n(no summary)\n' "$ver"
        exit 0
      fi
      printf '\n\033[1mAPP_VERSION: %s\033[0m\n\n' "$ver"
      printf '\033[1mInstance\033[0m\n'
      printf '  Inferred version: %s\n' "${STUB_AFTER_INFERRED_VER:-$ver}"
      if [ "${STUB_AFTER_STATE:-up_to_date}" = "behind" ]; then
        printf '  Status:           \033[33mBehind\033[0m\n\n'
      else
        printf '  Status:           \033[32mUp to date\033[0m\n\n'
      fi
      if [ -n "${STUB_AFTER_WS_INFERRED_VER:-}" ]; then
        printf '\033[1mWorkspace\033[0m\n'
        printf '  workspace-1\n'
        printf '    Inferred version: %s\n' "$STUB_AFTER_WS_INFERRED_VER"
        printf '    Status:           \033[32mUp to date\033[0m\n\n'
      fi
      if [ "${STUB_AFTER_STATE:-up_to_date}" = "behind" ]; then
        printf '\033[1mSummary\033[0m\n'
        printf '  Instance: \033[33mBehind\033[0m\n'
        if [ "${STUB_NO_WORKSPACES:-0}" = "1" ]; then
          printf '  No workspaces\n'
        else
          printf '  Workspaces: \033[32m0 up to date\033[0m, \033[33m1 behind\033[0m, \033[31m0 failed\033[0m (1 total)\n'
        fi
      else
        printf '\033[1mSummary\033[0m\n'
        printf '  Instance: \033[32mUp to date\033[0m\n'
        if [ "${STUB_NO_WORKSPACES:-0}" = "1" ]; then
          printf '  No workspaces\n'
        else
          printf '  Workspaces: \033[32m1 up to date\033[0m, \033[33m0 behind\033[0m, \033[31m0 failed\033[0m (1 total)\n'
        fi
      fi
      printf '\nConnection terminated unexpectedly\n'
      exit "${STUB_AFTER_EXIT:-0}"
    else
      cat "$STUB_BEFORE_FILE"
      exit "${STUB_BEFORE_EXIT:-0}"
    fi
    ;;
  "command:prod upgrade")
    if [ "${STUB_UPGRADE_FAIL:-0}" = "1" ]; then
      printf 'simulated upgrade failure\n' >&2
      exit 1
    fi
    : > "$STUB_UPGRADED_FILE"
    exit 0
    ;;
  *)
    printf 'unexpected yarn args: %s\n' "$*" >&2
    exit 99
    ;;
esac
STUB
chmod +x "$tmp/bin/yarn"

write_status() {
  local file=$1 app_ver=$2 inst_ver=$3 summary_state=$4
  shift 4
  {
    printf '\n\033[1mAPP_VERSION: %s\033[0m\n\n' "$app_ver"
    printf '\033[1mInstance\033[0m\n'
    printf '  Inferred version: %s\n' "$inst_ver"
    if [ "$summary_state" = "up_to_date" ]; then
      printf '  Status:           \033[32mUp to date\033[0m\n\n'
    else
      printf '  Status:           \033[33mBehind\033[0m\n\n'
    fi
    printf '\033[1mWorkspace\033[0m\n'
    if [ "$#" -eq 0 ]; then
      printf '  \033[2mNo provisioned workspaces found\033[0m\n\n'
    else
      local idx=0 ws_ver
      for ws_ver in "$@"; do
        idx=$((idx + 1))
        printf '  workspace-%d\n' "$idx"
        printf '    Inferred version: %s\n' "$ws_ver"
        if [ "$summary_state" = "up_to_date" ]; then
          printf '    Status:           \033[32mUp to date\033[0m\n\n'
        else
          printf '    Status:           \033[33mBehind\033[0m\n\n'
        fi
      done
    fi
    printf '\033[1mSummary\033[0m\n'
    if [ "$summary_state" = "up_to_date" ]; then
      printf '  Instance: \033[32mUp to date\033[0m\n'
      if [ "$#" -eq 0 ]; then
        printf '  No workspaces\n'
      else
        printf '  Workspaces: \033[32m%d up to date\033[0m, \033[33m0 behind\033[0m, \033[31m0 failed\033[0m (%d total)\n' "$#" "$#"
      fi
    else
      printf '  Instance: \033[33mBehind\033[0m\n'
      if [ "$#" -eq 0 ]; then
        printf '  No workspaces\n'
      else
        printf '  Workspaces: \033[32m0 up to date\033[0m, \033[33m%d behind\033[0m, \033[31m0 failed\033[0m (%d total)\n' "$#" "$#"
      fi
    fi
    printf '\nConnection terminated unexpectedly\n'
  } > "$file"
}

reset_markers() {
  rm -f "$tmp/markers.db"
}

seed_markers() {
  : > "$tmp/markers.db"
  local v
  for v in "$@"; do
    printf '%s\n' "$v" >> "$tmp/markers.db"
  done
}

# run_migrate <has_core> <app_ver> <no_ws> [script_args...]
# Optional caller env overrides:
#   TEST_OLD_ENV_SKIP, STUB_FAIL_MARKER_REGCLASS, STUB_FAIL_MARKER_READ,
#   STUB_FAIL_MARKER_WRITE, STUB_UPGRADE_FAIL, STUB_AFTER_STATE, STUB_AFTER_NO_SUMMARY,
#   STUB_BEFORE_EXIT, STUB_AFTER_EXIT
run_migrate() {
  local has_core=$1 app_ver=$2 no_ws=$3
  shift 3
  rm -f "$tmp/yarn.log" "$tmp/psql.log" "$tmp/upgraded" "$tmp/out.txt"
  : > "$tmp/yarn.log"
  : > "$tmp/psql.log"
  local rc=0
  if [ -n "${TEST_OLD_ENV_SKIP:-}" ]; then
    PATH="$tmp/bin:$PATH" \
      PG_DATABASE_URL="postgres://stub@localhost:5432/twenty" \
      APP_VERSION="$app_ver" \
      MIGRATE_ALLOW_STAGE_SKIP="$TEST_OLD_ENV_SKIP" \
      STUB_HAS_CORE="$has_core" \
      STUB_NO_WORKSPACES="$no_ws" \
      STUB_YARN_LOG="$tmp/yarn.log" \
      STUB_PSQL_LOG="$tmp/psql.log" \
      STUB_MARKER_DB="$tmp/markers.db" \
      STUB_BEFORE_FILE="$tmp/before.txt" \
      STUB_UPGRADED_FILE="$tmp/upgraded" \
      sh "$tmp/migrate.sh" "$@" > "$tmp/out.txt" 2>&1 || rc=$?
  else
    env -u MIGRATE_ALLOW_STAGE_SKIP \
      PATH="$tmp/bin:$PATH" \
      PG_DATABASE_URL="postgres://stub@localhost:5432/twenty" \
      APP_VERSION="$app_ver" \
      STUB_HAS_CORE="$has_core" \
      STUB_NO_WORKSPACES="$no_ws" \
      STUB_YARN_LOG="$tmp/yarn.log" \
      STUB_PSQL_LOG="$tmp/psql.log" \
      STUB_MARKER_DB="$tmp/markers.db" \
      STUB_BEFORE_FILE="$tmp/before.txt" \
      STUB_UPGRADED_FILE="$tmp/upgraded" \
      sh "$tmp/migrate.sh" "$@" > "$tmp/out.txt" 2>&1 || rc=$?
  fi
  return "$rc"
}

assert_upgrade_called() {
  grep -Fxq "command:prod upgrade" "$tmp/yarn.log" || fail "$1: expected yarn command:prod upgrade to be called"
}

assert_upgrade_not_called() {
  ! grep -Fxq "command:prod upgrade" "$tmp/yarn.log" || fail "$1: yarn command:prod upgrade must not be called"
}

assert_marker_recorded() {
  local ver=$1 msg=$2
  grep -Fxq "write_marker:$ver" "$tmp/psql.log" || fail "$msg: expected write_marker:$ver in psql log ($(cat "$tmp/psql.log"))"
  if ! { [ -f "$tmp/markers.db" ] && grep -Fxq "$ver" "$tmp/markers.db"; }; then
    fail "$msg: expected marker '$ver' persisted"
  fi
}

assert_marker_not_written() {
  ! grep -q '^write_marker:' "$tmp/psql.log" || fail "$1: marker must not be written (psql log: $(cat "$tmp/psql.log"))"
}

assert_marker_not_read() {
  ! grep -qE '^(to_regclass|validate_markers|read_marker:)' "$tmp/psql.log" || fail "$1: marker table must not be queried (psql log: $(cat "$tmp/psql.log"))"
}

# 1. Direct jump 2.15.0 -> 2.73.0 is refused without calling upgrade or writing a marker.
reset_markers
write_status "$tmp/before.txt" "2.73.0" "2.15.0" "behind" "2.15.0"
rc=0; run_migrate "t" "v2.73.0" "0" || rc=$?
assert_eq "$rc" 1 "direct 2.15.0 -> 2.73.0 must exit 1"
assert_upgrade_not_called "direct 2.15.0 -> 2.73.0"
assert_marker_not_written "direct 2.15.0 -> 2.73.0"
assert_grep '2\.15\.0' "$tmp/out.txt" "direct skip error names DB version"
assert_grep '2\.73\.0' "$tmp/out.txt" "direct skip error names image version"
assert_grep 'v2\.24\.0' "$tmp/out.txt" "direct skip error names next allowed stage"
assert_grep 'no completion marker' "$tmp/out.txt" "2.24.0 refusal states no completion marker was found"
assert_grep 'running the v2\.24\.0 stage records it' "$tmp/out.txt" "2.24.0 refusal explains running v2.24.0 records the marker"
assert_grep 'staged-upgrade-v2\.15-to-v2\.73\.md' "$tmp/out.txt" "direct skip error points to plan"
assert_grep 'values\.image.*digest' "$tmp/out.txt" "direct skip error directs operator to pin values.image to the stage digest"
assert_grep 'table' "$tmp/out.txt" "direct skip error references the plan table"
assert_not_grep 'allowStageSkip|--allow-stage-skip-to' "$tmp/out.txt" "refusal must not advertise bypass option"

# 2. Every documented single hop is allowed, never reads the marker, and records its stage marker.
for hop in \
  "2.15.0:2.24.0" \
  "2.24.0:2.35.0" \
  "2.35.0:2.45.0" \
  "2.45.0:2.55.0" \
  "2.55.0:2.69.0" \
  "2.69.0:2.73.0"; do
  reset_markers
  from=${hop%:*}
  to=${hop#*:}
  write_status "$tmp/before.txt" "$to" "$from" "behind" "$from"
  rc=0; run_migrate "t" "v$to" "0" || rc=$?
  assert_eq "$rc" 0 "documented hop $from -> $to must succeed (output: $(cat "$tmp/out.txt"))"
  assert_upgrade_called "documented hop $from -> $to"
  assert_marker_not_read "documented hop $from -> $to"
  assert_marker_recorded "$to" "documented hop $from -> $to"
done

# 2b. Documented hop with zero workspaces (e.g. 2.69.0 -> 2.73.0) is allowed and records marker.
reset_markers
write_status "$tmp/before.txt" "2.73.0" "2.69.0" "behind"
rc=0; run_migrate "t" "v2.73.0" "1" || rc=$?
assert_eq "$rc" 0 "documented hop 2.69.0 -> 2.73.0 with no workspaces must succeed"
assert_upgrade_called "documented hop 2.69.0 -> 2.73.0 with no workspaces"
assert_marker_not_read "documented hop 2.69.0 -> 2.73.0 with no workspaces"
assert_marker_recorded "2.73.0" "documented hop 2.69.0 -> 2.73.0 with no workspaces"

# 3. Intermediate stage skips (2.24 -> 2.45, 2.55 -> 2.73) are refused without querying marker or calling upgrade.
reset_markers
write_status "$tmp/before.txt" "2.45.0" "2.24.0" "behind" "2.24.0"
rc=0; run_migrate "t" "v2.45.0" "0" || rc=$?
assert_eq "$rc" 1 "skip 2.24.0 -> 2.45.0 must exit 1"
assert_upgrade_not_called "skip 2.24.0 -> 2.45.0"
assert_marker_not_read "skip 2.24.0 -> 2.45.0"
assert_marker_not_written "skip 2.24.0 -> 2.45.0"
assert_grep '2\.24\.0' "$tmp/out.txt" "2.24 -> 2.45 error names DB version"
assert_grep '2\.45\.0' "$tmp/out.txt" "2.24 -> 2.45 error names image version"
assert_grep 'v2\.35\.0' "$tmp/out.txt" "2.24 -> 2.45 error names next stage v2.35.0"
assert_not_grep 'allowStageSkip|--allow-stage-skip-to' "$tmp/out.txt" "2.24 -> 2.45 refusal must not advertise bypass"

reset_markers
write_status "$tmp/before.txt" "2.73.0" "2.55.0" "behind" "2.55.0"
rc=0; run_migrate "t" "v2.73.0" "0" || rc=$?
assert_eq "$rc" 1 "skip 2.55.0 -> 2.73.0 must exit 1"
assert_upgrade_not_called "skip 2.55.0 -> 2.73.0"
assert_marker_not_read "skip 2.55.0 -> 2.73.0"
assert_marker_not_written "skip 2.55.0 -> 2.73.0"
assert_grep 'v2\.69\.0' "$tmp/out.txt" "2.55 -> 2.73 error names next stage v2.69.0"

# 4. Highest inferred version drives the guard: after a complete v2.24.0 hop, v2.35.0
#    can report Instance 2.23.0 and Workspace 2.24.0; advancing to 2.35.0 is allowed
#    via db_max without consulting the marker, while skipping to 2.45.0 is refused.
reset_markers
write_status "$tmp/before.txt" "2.35.0" "2.23.0" "behind" "2.24.0"
rc=0; run_migrate "t" "v2.35.0" "0" || rc=$?
assert_eq "$rc" 0 "instance 2.23.0 + workspace 2.24.0 -> 2.35.0 must succeed (output: $(cat "$tmp/out.txt"))"
assert_upgrade_called "instance 2.23.0 + workspace 2.24.0 -> 2.35.0"
assert_marker_not_read "instance 2.23.0 + workspace 2.24.0 -> 2.35.0"
assert_marker_recorded "2.35.0" "instance 2.23.0 + workspace 2.24.0 -> 2.35.0"
assert_grep 'image v2\.35\.0; database last migrated by Twenty 2\.24\.0' "$tmp/out.txt" "single log line reports highest inferred version 2.24.0"

reset_markers
write_status "$tmp/before.txt" "2.45.0" "2.23.0" "behind" "2.24.0"
rc=0; run_migrate "t" "v2.45.0" "0" || rc=$?
assert_eq "$rc" 1 "instance 2.23.0 + workspace 2.24.0 -> 2.45.0 must exit 1"
assert_upgrade_not_called "instance 2.23.0 + workspace 2.24.0 -> 2.45.0"
assert_marker_not_read "instance 2.23.0 + workspace 2.24.0 -> 2.45.0"
assert_grep '2\.24\.0' "$tmp/out.txt" "2.23.0/2.24.0 -> 2.45.0 error names highest inferred version 2.24.0"
assert_grep '2\.45\.0' "$tmp/out.txt" "2.23.0/2.24.0 -> 2.45.0 error names image version 2.45.0"
assert_grep 'v2\.35\.0' "$tmp/out.txt" "2.23.0/2.24.0 -> 2.45.0 error names next stage v2.35.0"

# 4b. Completion marker for the 2.24.0 boundary (no 2.23.0 floor).
# 2.23.0 without marker table -> 2.35.0 refused naming v2.24.0.
reset_markers
write_status "$tmp/before.txt" "2.35.0" "2.23.0" "behind"
rc=0; run_migrate "t" "v2.35.0" "1" || rc=$?
assert_eq "$rc" 1 "2.23.0 without marker -> 2.35.0 must exit 1"
assert_upgrade_not_called "2.23.0 without marker -> 2.35.0"
assert_marker_not_written "2.23.0 without marker -> 2.35.0"
grep -Fxq "to_regclass" "$tmp/psql.log" || fail "2.23.0 without marker must check to_regclass first"
! grep -q '^read_marker:' "$tmp/psql.log" || fail "missing marker table must not query completed_stage"
assert_grep '2\.23\.0' "$tmp/out.txt" "2.23.0 without marker error names DB version 2.23.0"
assert_grep '2\.35\.0' "$tmp/out.txt" "2.23.0 without marker error names image version 2.35.0"
assert_grep 'v2\.24\.0' "$tmp/out.txt" "2.23.0 without marker error names next stage v2.24.0"
assert_grep 'no completion marker' "$tmp/out.txt" "2.23.0 without marker says no completion marker found"
assert_grep 'running the v2\.24\.0 stage records it' "$tmp/out.txt" "2.23.0 without marker says running v2.24.0 records it"

# 2.23.0 with marker table present but lacking exact 2.24.0 row -> 2.35.0 refused naming v2.24.0.
seed_markers "2.23.0" "2.35.0"
write_status "$tmp/before.txt" "2.35.0" "2.23.0" "behind"
rc=0; run_migrate "t" "v2.35.0" "1" || rc=$?
assert_eq "$rc" 1 "2.23.0 with non-2.24.0 markers -> 2.35.0 must exit 1"
assert_upgrade_not_called "2.23.0 with non-2.24.0 markers -> 2.35.0"
assert_marker_not_written "2.23.0 with non-2.24.0 markers -> 2.35.0"
grep -Fxq "read_marker:2.24.0" "$tmp/psql.log" || fail "must query exact version 2.24.0"
assert_grep 'v2\.24\.0' "$tmp/out.txt" "2.23.0 with wrong markers error names v2.24.0"

# 2.23.0 with exact 2.24.0 marker -> 2.35.0 allowed, logs marker usage, records 2.35.0.
seed_markers "2.24.0"
write_status "$tmp/before.txt" "2.35.0" "2.23.0" "behind"
rc=0; run_migrate "t" "v2.35.0" "1" || rc=$?
assert_eq "$rc" 0 "2.23.0 with 2.24.0 marker -> 2.35.0 must succeed (output: $(cat "$tmp/out.txt"))"
assert_upgrade_called "2.23.0 with 2.24.0 marker -> 2.35.0"
assert_marker_recorded "2.35.0" "2.23.0 with 2.24.0 marker -> 2.35.0"
assert_grep 'image v2\.35\.0; database last migrated by Twenty 2\.23\.0' "$tmp/out.txt" "2.23.0 with marker log line reports 2.23.0"
assert_grep 'completion marker.*2\.24\.0' "$tmp/out.txt" "must log when 2.24.0 marker is used"

# End-to-end zero-workspace chain: 2.15.0 -> 2.24.0 records 2.24.0, then 2.23.0 -> 2.35.0 uses it.
reset_markers
write_status "$tmp/before.txt" "2.24.0" "2.15.0" "behind"
rc=0; run_migrate "t" "v2.24.0" "1" || rc=$?
assert_eq "$rc" 0 "zero-workspace 2.15.0 -> 2.24.0 must succeed"
assert_marker_recorded "2.24.0" "zero-workspace 2.15.0 -> 2.24.0"
write_status "$tmp/before.txt" "2.35.0" "2.23.0" "behind"
rc=0; run_migrate "t" "v2.35.0" "1" || rc=$?
assert_eq "$rc" 0 "zero-workspace 2.23.0 -> 2.35.0 after v2.24.0 must succeed via marker"
assert_upgrade_called "zero-workspace 2.23.0 -> 2.35.0 after v2.24.0"
assert_marker_recorded "2.35.0" "zero-workspace 2.23.0 -> 2.35.0 after v2.24.0"

# 2.23.0 with 2.24.0 marker -> 2.45.0 refused naming v2.35.0 (later boundaries compare db_max).
seed_markers "2.24.0"
write_status "$tmp/before.txt" "2.45.0" "2.23.0" "behind"
rc=0; run_migrate "t" "v2.45.0" "1" || rc=$?
assert_eq "$rc" 1 "2.23.0 with 2.24.0 marker -> 2.45.0 must exit 1"
assert_upgrade_not_called "2.23.0 with 2.24.0 marker -> 2.45.0"
assert_marker_not_written "2.23.0 with 2.24.0 marker -> 2.45.0"
assert_grep '2\.23\.0' "$tmp/out.txt" "2.23.0+marker -> 2.45.0 error names DB version 2.23.0"
assert_grep '2\.45\.0' "$tmp/out.txt" "2.23.0+marker -> 2.45.0 error names image version 2.45.0"
assert_grep 'v2\.35\.0' "$tmp/out.txt" "2.23.0+marker -> 2.45.0 error names next stage v2.35.0"

# Non-2.24.0 boundaries never consult markers: 2.24.0 with 2.35.0 marker -> 2.45.0 still refused.
seed_markers "2.24.0" "2.35.0"
write_status "$tmp/before.txt" "2.45.0" "2.24.0" "behind"
rc=0; run_migrate "t" "v2.45.0" "1" || rc=$?
assert_eq "$rc" 1 "2.24.0 with 2.35.0 marker -> 2.45.0 must still exit 1"
assert_upgrade_not_called "2.24.0 with 2.35.0 marker -> 2.45.0"
assert_marker_not_read "2.24.0 with 2.35.0 marker -> 2.45.0"
assert_grep 'v2\.35\.0' "$tmp/out.txt" "2.24.0 -> 2.45.0 names v2.35.0"

# 2.22.0 without marker -> 2.35.0 refused naming v2.24.0.
reset_markers
write_status "$tmp/before.txt" "2.35.0" "2.22.0" "behind"
rc=0; run_migrate "t" "v2.35.0" "1" || rc=$?
assert_eq "$rc" 1 "2.22.0 -> 2.35.0 must exit 1"
assert_upgrade_not_called "2.22.0 -> 2.35.0"
assert_grep '2\.22\.0' "$tmp/out.txt" "2.22.0 -> 2.35.0 error names DB version 2.22.0"
assert_grep '2\.35\.0' "$tmp/out.txt" "2.22.0 -> 2.35.0 error names image version 2.35.0"
assert_grep 'v2\.24\.0' "$tmp/out.txt" "2.22.0 -> 2.35.0 error names next stage v2.24.0"

# Downgrade 2.24.0 -> 2.23.0 refused even when 2.24.0 marker exists.
seed_markers "2.24.0"
write_status "$tmp/before.txt" "2.23.0" "2.24.0" "behind"
rc=0; run_migrate "t" "v2.23.0" "1" || rc=$?
assert_eq "$rc" 1 "downgrade 2.24.0 -> 2.23.0 must still exit 1"
assert_upgrade_not_called "downgrade 2.24.0 -> 2.23.0"
assert_marker_not_written "downgrade 2.24.0 -> 2.23.0"
assert_grep 'cannot downgrade' "$tmp/out.txt" "downgrade 2.24.0 -> 2.23.0 error message"

# 4c. Marker is written ONLY after post-upgrade "Up to date" succeeds.
reset_markers
write_status "$tmp/before.txt" "2.24.0" "2.15.0" "behind" "2.15.0"
rc=0; STUB_UPGRADE_FAIL=1 run_migrate "t" "v2.24.0" "0" || rc=$?
assert_eq "$rc" 1 "failed yarn upgrade must exit non-zero"
assert_marker_not_written "failed yarn upgrade must not write marker"

reset_markers
write_status "$tmp/before.txt" "2.24.0" "2.15.0" "behind" "2.15.0"
rc=0; STUB_AFTER_STATE=behind run_migrate "t" "v2.24.0" "0" || rc=$?
assert_eq "$rc" 1 "post-upgrade Behind must exit 1"
assert_upgrade_called "post-upgrade Behind"
assert_marker_not_written "post-upgrade Behind must not write marker"

reset_markers
write_status "$tmp/before.txt" "2.24.0" "2.15.0" "behind" "2.15.0"
rc=0; STUB_AFTER_NO_SUMMARY=1 run_migrate "t" "v2.24.0" "0" || rc=$?
assert_eq "$rc" 1 "post-upgrade missing Summary must exit 1"
assert_upgrade_called "post-upgrade missing Summary"
assert_marker_not_written "post-upgrade missing Summary must not write marker"

# Pre-upgrade upgrade:status printing valid output but exiting non-zero must fail closed before upgrade.
reset_markers
write_status "$tmp/before.txt" "2.24.0" "2.15.0" "behind" "2.15.0"
rc=0; STUB_BEFORE_EXIT=2 run_migrate "t" "v2.24.0" "0" || rc=$?
assert_eq "$rc" 1 "pre-upgrade upgrade:status non-zero exit must exit 1"
assert_upgrade_not_called "pre-upgrade upgrade:status non-zero exit"
assert_marker_not_written "pre-upgrade upgrade:status non-zero exit"
assert_grep 'ERROR:.*upgrade:status.*2' "$tmp/out.txt" "pre-upgrade non-zero exit error names exit code"
assert_grep 'Inferred version: 2\.15\.0' "$tmp/out.txt" "pre-upgrade non-zero exit prints stripped output tail"

# Post-upgrade upgrade:status printing valid output but exiting non-zero must fail closed without writing a marker.
reset_markers
write_status "$tmp/before.txt" "2.24.0" "2.15.0" "behind" "2.15.0"
rc=0; STUB_AFTER_EXIT=3 run_migrate "t" "v2.24.0" "0" || rc=$?
assert_eq "$rc" 1 "post-upgrade upgrade:status non-zero exit must exit 1"
assert_upgrade_called "post-upgrade upgrade:status non-zero exit"
assert_marker_not_written "post-upgrade upgrade:status non-zero exit"
assert_grep 'ERROR:.*upgrade:status.*3' "$tmp/out.txt" "post-upgrade non-zero exit error names exit code"
assert_grep 'Instance: Up to date' "$tmp/out.txt" "post-upgrade non-zero exit prints stripped output tail"

# Idempotent marker write (ON CONFLICT DO NOTHING) across repeated runs.
seed_markers "2.24.0"
write_status "$tmp/before.txt" "2.24.0" "2.24.0" "up_to_date" "2.24.0"
rc=0; run_migrate "t" "v2.24.0" "0" || rc=$?
assert_eq "$rc" 0 "repeated v2.24.0 run must succeed idempotently"
assert_eq "$(grep -c '^2\.24\.0$' "$tmp/markers.db")" 1 "idempotent marker write must keep single row"

# 4d. Marker read and write psql errors fail the hook.
reset_markers
write_status "$tmp/before.txt" "2.35.0" "2.23.0" "behind"
rc=0; STUB_FAIL_MARKER_REGCLASS=1 run_migrate "t" "v2.35.0" "1" || rc=$?
assert_eq "$rc" 1 "to_regclass psql error must fail the hook"
assert_upgrade_not_called "to_regclass psql error"
assert_marker_not_written "to_regclass psql error"

seed_markers "2.24.0"
write_status "$tmp/before.txt" "2.35.0" "2.23.0" "behind"
rc=0; STUB_FAIL_MARKER_READ=1 run_migrate "t" "v2.35.0" "1" || rc=$?
assert_eq "$rc" 1 "marker read psql error must fail the hook"
assert_upgrade_not_called "marker read psql error"
assert_marker_not_written "marker read psql error"

reset_markers
write_status "$tmp/before.txt" "2.24.0" "2.15.0" "behind" "2.15.0"
rc=0; STUB_FAIL_MARKER_WRITE=1 run_migrate "t" "v2.24.0" "0" || rc=$?
assert_eq "$rc" 1 "marker write psql error must fail the hook"
assert_upgrade_called "marker write psql error occurs after upgrade"
[ ! -f "$tmp/markers.db" ] || fail "failed marker write must not persist marker"

# 5. Fresh database (has_core=f) goes straight to v2.73.0 without being blocked and records 2.73.0.
reset_markers
write_status "$tmp/before.txt" "2.73.0" "2.73.0" "up_to_date"
rc=0; run_migrate "f" "v2.73.0" "1" || rc=$?
assert_eq "$rc" 0 "fresh DB to v2.73.0 must succeed"
grep -Fxq "database:init:prod" "$tmp/yarn.log" || fail "fresh DB must run database:init:prod"
assert_upgrade_called "fresh DB to v2.73.0"
assert_marker_not_read "fresh DB to v2.73.0"
assert_marker_recorded "2.73.0" "fresh DB to v2.73.0"

# 5b. Even if post-init upgrade:status reported a lagging version, has_core=f still exempts it from the stage guard.
reset_markers
write_status "$tmp/before.txt" "2.73.0" "2.15.0" "behind"
rc=0; run_migrate "f" "v2.73.0" "1" || rc=$?
assert_eq "$rc" 0 "fresh DB must be exempt from stage guard"
assert_upgrade_called "fresh DB lagging status"
assert_marker_not_read "fresh DB lagging status"
assert_marker_recorded "2.73.0" "fresh DB lagging status"

# 6. Re-sync where pre-upgrade Summary is already up to date is exempt from the staged-upgrade guard.
reset_markers
write_status "$tmp/before.txt" "2.73.0" "2.73.0" "up_to_date" "2.73.0"
rc=0; run_migrate "t" "v2.73.0" "0" || rc=$?
assert_eq "$rc" 0 "up-to-date re-sync at v2.73.0 must succeed"
assert_upgrade_called "up-to-date re-sync at v2.73.0"
assert_marker_not_read "up-to-date re-sync at v2.73.0"
assert_marker_recorded "2.73.0" "up-to-date re-sync at v2.73.0"

# 6b. Up-to-date pre-upgrade Summary is exempt from the staged-upgrade guard even if inferred version lagged.
reset_markers
write_status "$tmp/before.txt" "2.73.0" "2.15.0" "up_to_date" "2.15.0"
rc=0; run_migrate "t" "v2.73.0" "0" || rc=$?
assert_eq "$rc" 0 "up-to-date Summary must be exempt from stage guard"
assert_upgrade_called "up-to-date Summary lagging inferred version"
assert_marker_not_read "up-to-date Summary lagging inferred version"

# 7. Upgrades beyond 2.73.0 that cross no boundary are allowed.
reset_markers
write_status "$tmp/before.txt" "2.74.0" "2.73.0" "behind" "2.73.0"
rc=0; run_migrate "t" "v2.74.0" "0" || rc=$?
assert_eq "$rc" 0 "post-2.73 upgrade 2.73.0 -> 2.74.0 must succeed"
assert_upgrade_called "2.73.0 -> 2.74.0"
assert_marker_recorded "2.74.0" "2.73.0 -> 2.74.0"

reset_markers
write_status "$tmp/before.txt" "2.90.0" "2.73.0" "behind" "2.73.0"
rc=0; run_migrate "t" "v2.90.0" "0" || rc=$?
assert_eq "$rc" 0 "post-2.73 upgrade 2.73.0 -> 2.90.0 must succeed"
assert_upgrade_called "2.73.0 -> 2.90.0"
assert_marker_recorded "2.90.0" "2.73.0 -> 2.90.0"

# 8. No bypass exists: legacy env MIGRATE_ALLOW_STAGE_SKIP has no effect, and
#    migrate.sh rejects any CLI argument (including --allow-stage-skip-to=2.73.0)
#    with a non-zero exit before calling psql or yarn.
reset_markers
write_status "$tmp/before.txt" "2.73.0" "2.15.0" "behind" "2.15.0"
rc=0; TEST_OLD_ENV_SKIP="true" run_migrate "t" "v2.73.0" "0" || rc=$?
assert_eq "$rc" 1 "legacy env MIGRATE_ALLOW_STAGE_SKIP=true must have no effect"
assert_upgrade_not_called "legacy env MIGRATE_ALLOW_STAGE_SKIP=true"
assert_marker_not_written "legacy env MIGRATE_ALLOW_STAGE_SKIP=true"

for bad_arg in \
  "--allow-stage-skip-to=2.73.0" \
  "--allow-stage-skip-to=2.35.0" \
  "--allow-stage-skip-to" \
  "--unknown" \
  "--help" \
  "2.73.0"; do
  reset_markers
  write_status "$tmp/before.txt" "2.73.0" "2.15.0" "behind" "2.15.0"
  rc=0; run_migrate "t" "v2.73.0" "0" "$bad_arg" || rc=$?
  assert_eq "$rc" 1 "CLI arg '$bad_arg' must exit 1"
  assert_upgrade_not_called "CLI arg '$bad_arg'"
  assert_marker_not_written "CLI arg '$bad_arg'"
  [ ! -s "$tmp/psql.log" ] || fail "CLI arg '$bad_arg' must exit before calling psql"
done

# Any CLI argument is rejected even when the hop itself would otherwise be allowed.
reset_markers
write_status "$tmp/before.txt" "2.73.0" "2.73.0" "up_to_date" "2.73.0"
rc=0; run_migrate "t" "v2.73.0" "0" "--allow-stage-skip-to=2.73.0" || rc=$?
assert_eq "$rc" 1 "CLI arg on up-to-date DB must still exit 1"
assert_upgrade_not_called "CLI arg on up-to-date DB"
[ ! -s "$tmp/psql.log" ] || fail "CLI arg on up-to-date DB must exit before calling psql"

# Invalid APP_VERSION (including prerelease and build-suffixed versions) fails closed before any database work.
for bad_ver in "latest" "2.24" "2.24.0'; DROP SCHEMA core;--" "2.24.0-rc.1" "v2.35.0-rc.1" "2.35.0+build.1"; do
  reset_markers
  write_status "$tmp/before.txt" "2.24.0" "2.15.0" "behind" "2.15.0"
  rc=0; run_migrate "t" "$bad_ver" "0" || rc=$?
  assert_eq "$rc" 1 "invalid APP_VERSION '$bad_ver' must fail closed"
  assert_upgrade_not_called "invalid APP_VERSION '$bad_ver'"
  [ ! -s "$tmp/psql.log" ] || fail "invalid APP_VERSION '$bad_ver' must exit before calling psql"
  [ ! -s "$tmp/yarn.log" ] || fail "invalid APP_VERSION '$bad_ver' must exit before calling yarn"
  assert_grep 'ERROR:' "$tmp/out.txt" "invalid APP_VERSION '$bad_ver' must log ERROR"
done

# 9. Downgrade is refused.
reset_markers
write_status "$tmp/before.txt" "2.69.0" "2.73.0" "behind" "2.73.0"
rc=0; run_migrate "t" "v2.69.0" "0" || rc=$?
assert_eq "$rc" 1 "downgrade 2.73.0 -> 2.69.0 must exit 1"
assert_upgrade_not_called "downgrade 2.73.0 -> 2.69.0"
assert_grep 'cannot downgrade' "$tmp/out.txt" "downgrade error message"

# 9b. Upstream v2.35+ downgrade where Instance reports "unknown" and Workspace reports the newer version.
write_status "$tmp/before.txt" "2.73.0" "unknown" "behind" "2.74.0"
rc=0; run_migrate "t" "v2.73.0" "0" || rc=$?
assert_eq "$rc" 1 "downgrade with Instance unknown + Workspace 2.74.0 must exit 1"
assert_upgrade_not_called "downgrade unknown + 2.74.0"

# 9c. All-unknown inferred version (0 workspaces on a newer DB) fails closed.
write_status "$tmp/before.txt" "2.73.0" "unknown" "behind"
rc=0; run_migrate "t" "v2.73.0" "1" || rc=$?
assert_eq "$rc" 1 "all-unknown inferred version must fail closed"
assert_upgrade_not_called "all-unknown inferred version"

# 9d. Prerelease and build-suffixed inferred versions are refused before downgrade and stage checks.
# Database 2.24.0-rc.1 -> 2.35.0 must be refused (must not treat 2.24.0-rc.1 as 2.24.0).
reset_markers
write_status "$tmp/before.txt" "2.35.0" "2.24.0-rc.1" "behind" "2.24.0-rc.1"
rc=0; run_migrate "t" "v2.35.0" "0" || rc=$?
assert_eq "$rc" 1 "prerelease DB 2.24.0-rc.1 -> 2.35.0 must exit 1"
assert_upgrade_not_called "prerelease DB 2.24.0-rc.1 -> 2.35.0"
assert_marker_not_written "prerelease DB 2.24.0-rc.1 -> 2.35.0"
assert_grep 'ERROR:' "$tmp/out.txt" "2.24.0-rc.1 -> 2.35.0 must log ERROR"
assert_grep '2\.24\.0-rc\.1' "$tmp/out.txt" "2.24.0-rc.1 -> 2.35.0 error must name offending value"

# Build-suffixed inferred version is also refused.
reset_markers
write_status "$tmp/before.txt" "2.35.0" "2.24.0+build.1" "behind" "2.24.0+build.1"
rc=0; run_migrate "t" "v2.35.0" "0" || rc=$?
assert_eq "$rc" 1 "build-suffixed DB 2.24.0+build.1 -> 2.35.0 must exit 1"
assert_upgrade_not_called "build-suffixed DB 2.24.0+build.1 -> 2.35.0"
assert_marker_not_written "build-suffixed DB 2.24.0+build.1 -> 2.35.0"
assert_grep 'ERROR:' "$tmp/out.txt" "2.24.0+build.1 error must log ERROR"
assert_grep '2\.24\.0\+build\.1' "$tmp/out.txt" "2.24.0+build.1 error must name offending value"

# 9e. Prerelease 2.24.0-rc.1 alongside a valid 2.24.0 must be refused (never silently dropped).
reset_markers
write_status "$tmp/before.txt" "2.35.0" "2.24.0" "behind" "2.24.0-rc.1"
rc=0; run_migrate "t" "v2.35.0" "0" || rc=$?
assert_eq "$rc" 1 "valid 2.24.0 + prerelease 2.24.0-rc.1 -> 2.35.0 must exit 1"
assert_upgrade_not_called "valid 2.24.0 + prerelease 2.24.0-rc.1 -> 2.35.0"
assert_marker_not_written "valid 2.24.0 + prerelease 2.24.0-rc.1 -> 2.35.0"
assert_grep 'ERROR:' "$tmp/out.txt" "valid 2.24.0 + 2.24.0-rc.1 must log ERROR"
assert_grep '2\.24\.0-rc\.1' "$tmp/out.txt" "valid 2.24.0 + 2.24.0-rc.1 error must name offending value"

reset_markers
write_status "$tmp/before.txt" "2.35.0" "2.24.0-rc.1" "behind" "2.24.0"
rc=0; run_migrate "t" "v2.35.0" "0" || rc=$?
assert_eq "$rc" 1 "prerelease 2.24.0-rc.1 + valid 2.24.0 -> 2.35.0 must exit 1"
assert_upgrade_not_called "prerelease 2.24.0-rc.1 + valid 2.24.0 -> 2.35.0"
assert_marker_not_written "prerelease 2.24.0-rc.1 + valid 2.24.0 -> 2.35.0"
assert_grep 'ERROR:' "$tmp/out.txt" "2.24.0-rc.1 + valid 2.24.0 must log ERROR"
assert_grep '2\.24\.0-rc\.1' "$tmp/out.txt" "2.24.0-rc.1 + valid 2.24.0 error must name offending value"

# 9f. Downgrade case with prerelease (2.74.0-rc.1 -> 2.73.0) is refused before downgrade check.
reset_markers
write_status "$tmp/before.txt" "2.73.0" "2.74.0-rc.1" "behind" "2.74.0-rc.1"
rc=0; run_migrate "t" "v2.73.0" "0" || rc=$?
assert_eq "$rc" 1 "prerelease downgrade 2.74.0-rc.1 -> 2.73.0 must exit 1"
assert_upgrade_not_called "prerelease downgrade 2.74.0-rc.1 -> 2.73.0"
assert_marker_not_written "prerelease downgrade 2.74.0-rc.1 -> 2.73.0"
assert_grep 'ERROR:' "$tmp/out.txt" "2.74.0-rc.1 -> 2.73.0 must log ERROR"
assert_grep '2\.74\.0-rc\.1' "$tmp/out.txt" "2.74.0-rc.1 -> 2.73.0 error must name offending value"
assert_not_grep 'cannot downgrade' "$tmp/out.txt" "2.74.0-rc.1 -> 2.73.0 must fail version validation before downgrade check"

write_status "$tmp/before.txt" "2.73.0" "unknown" "behind" "2.74.0-rc.1"
rc=0; run_migrate "t" "v2.73.0" "0" || rc=$?
assert_eq "$rc" 1 "Instance unknown + Workspace 2.74.0-rc.1 -> 2.73.0 must exit 1"
assert_upgrade_not_called "Instance unknown + Workspace 2.74.0-rc.1 -> 2.73.0"
assert_grep '2\.74\.0-rc\.1' "$tmp/out.txt" "unknown + 2.74.0-rc.1 error must name offending value"

# Leading 'v' on a plain X.Y.Z inferred version is accepted.
reset_markers
write_status "$tmp/before.txt" "2.35.0" "v2.24.0" "behind" "v2.24.0"
rc=0; run_migrate "t" "v2.35.0" "0" || rc=$?
assert_eq "$rc" 0 "plain X.Y.Z with optional leading v (v2.24.0 -> 2.35.0) must succeed"
assert_upgrade_called "v2.24.0 -> 2.35.0"
assert_marker_recorded "2.35.0" "v2.24.0 -> 2.35.0"

# 9g. Prerelease in post-upgrade upgrade:status output fails closed and writes no marker.
reset_markers
write_status "$tmp/before.txt" "2.24.0" "2.15.0" "behind" "2.15.0"
rc=0; STUB_AFTER_INFERRED_VER="2.24.0-rc.1" run_migrate "t" "v2.24.0" "0" || rc=$?
assert_eq "$rc" 1 "prerelease in post-upgrade Instance inferred version must exit 1"
assert_upgrade_called "prerelease in post-upgrade Instance inferred version"
assert_marker_not_written "prerelease in post-upgrade Instance inferred version must not write marker"
assert_grep 'ERROR:' "$tmp/out.txt" "post-upgrade prerelease must log ERROR"
assert_grep '2\.24\.0-rc\.1' "$tmp/out.txt" "post-upgrade prerelease error must name offending value"

reset_markers
write_status "$tmp/before.txt" "2.24.0" "2.15.0" "behind" "2.15.0"
rc=0; STUB_AFTER_WS_INFERRED_VER="2.24.0-rc.1" run_migrate "t" "v2.24.0" "0" || rc=$?
assert_eq "$rc" 1 "prerelease in post-upgrade Workspace inferred version must exit 1"
assert_upgrade_called "prerelease in post-upgrade Workspace inferred version"
assert_marker_not_written "prerelease in post-upgrade Workspace inferred version must not write marker"
assert_grep '2\.24\.0-rc\.1' "$tmp/out.txt" "post-upgrade Workspace prerelease error must name offending value"

# 9g2. A prerelease or non-X.Y.Z marker row in axle_migrate.completed_stage fails closed on read.
seed_markers "2.24.0-rc.1"
write_status "$tmp/before.txt" "2.35.0" "2.23.0" "behind"
rc=0; run_migrate "t" "v2.35.0" "1" || rc=$?
assert_eq "$rc" 1 "prerelease marker row 2.24.0-rc.1 must fail closed"
assert_upgrade_not_called "prerelease marker row 2.24.0-rc.1"
assert_marker_not_written "prerelease marker row 2.24.0-rc.1"
assert_grep 'ERROR:' "$tmp/out.txt" "prerelease marker row must log ERROR"
assert_grep '2\.24\.0-rc\.1' "$tmp/out.txt" "prerelease marker row error must name offending value"

seed_markers "2.24.0" "2.24.0-rc.1"
write_status "$tmp/before.txt" "2.35.0" "2.23.0" "behind"
rc=0; run_migrate "t" "v2.35.0" "1" || rc=$?
assert_eq "$rc" 1 "prerelease marker row alongside valid 2.24.0 must fail closed"
assert_upgrade_not_called "prerelease marker row alongside valid 2.24.0"
assert_marker_not_written "prerelease marker row alongside valid 2.24.0"
assert_grep 'ERROR:' "$tmp/out.txt" "prerelease marker alongside 2.24.0 must log ERROR"
assert_grep '2\.24\.0-rc\.1' "$tmp/out.txt" "prerelease marker alongside 2.24.0 error must name offending value"

seed_markers "2.24.0"
write_status "$tmp/before.txt" "2.35.0" "2.23.0" "behind"
rc=0; STUB_FAIL_MARKER_VALIDATE=1 run_migrate "t" "v2.35.0" "1" || rc=$?
assert_eq "$rc" 1 "marker validation psql error must fail closed"
assert_upgrade_not_called "marker validation psql error"
assert_marker_not_written "marker validation psql error"

# 9h. strip() uses portable POSIX sed (no GNU \x1b escape) and strips ANSI escapes under sed --posix.
! grep -Fq '\x1b' "${MODULE_DIR}/migrations/migrate.sh" || fail "migrate.sh must not use GNU-only \\x1b in sed"
if sed --posix '' </dev/null >/dev/null 2>&1; then
  real_sed=$(command -v sed)
  cat > "$tmp/bin/sed" <<EOF
#!/bin/sh
exec "$real_sed" --posix "\$@"
EOF
  chmod +x "$tmp/bin/sed"
  reset_markers
  write_status "$tmp/before.txt" "2.73.0" "2.69.0" "behind" "2.69.0"
  rc=0; run_migrate "t" "v2.73.0" "0" || rc=$?
  rm -f "$tmp/bin/sed"
  assert_eq "$rc" 0 "migrate.sh must work under sed --posix (output: $(cat "$tmp/out.txt"))"
  assert_upgrade_called "sed --posix hop 2.69.0 -> 2.73.0"
fi

# 10. Stages encoded in migrate.sh match the intermediate stages in the staged upgrade plan.
python3 - "${MODULE_DIR}/migrations/migrate.sh" "${MODULE_DIR}/migrations/staged-upgrade-v2.15-to-v2.73.md" <<'PY' || fail "stage boundaries in migrate.sh diverge from staged-upgrade-v2.15-to-v2.73.md"
import pathlib, re, sys

script = pathlib.Path(sys.argv[1]).read_text()
plan = pathlib.Path(sys.argv[2]).read_text()

m = re.search(r'^STAGE_BOUNDARIES="([^"]+)"', script, re.M)
assert m, "STAGE_BOUNDARIES assignment not found in migrate.sh"
script_stages = m.group(1).split()

# Intermediate stages in the plan table: numeric Stage rows (not baseline "0 (...)" or "(target)").
plan_stages = []
for line in plan.splitlines():
    row = re.match(r'^\|\s*(\d+)\s*\|\s*`v(\d+\.\d+\.\d+)`\s*\|', line)
    if row:
        plan_stages.append(row.group(2))

assert plan_stages, "no intermediate stages parsed from plan table"
assert script_stages == plan_stages, f"migrate.sh {script_stages} != plan {plan_stages}"
print(f"stage boundaries match plan: {script_stages}")
PY

# 11. Scripts, chart values, and rendered chart expose no stage-skip bypass.
! grep -q 'allow-stage-skip' "${MODULE_DIR}/migrations/migrate.sh" || fail "migrate.sh must not contain allow-stage-skip"
grep -Fq 'DROP SCHEMA IF EXISTS axle_migrate CASCADE;' "${MODULE_DIR}/migrations/restore.sh" || fail "restore.sh must explicitly drop axle_migrate"
! grep -q 'allowStageSkip' "${CHART_DIR}/values.yaml" || fail "chart/values.yaml must not define allowStageSkip"
! grep -q 'allowStageSkip' "${CHART_DIR}/values.schema.json" || fail "chart/values.schema.json must not define allowStageSkip"

skip_without_helm

out_default="$tmp/render-default.yaml"
out_legacy_val="$tmp/render-legacy-val.yaml"
render > "$out_default"
render --set migrate.allowStageSkip=true > "$out_legacy_val"
cmp -s "$out_default" "$out_legacy_val" || fail "setting migrate.allowStageSkip=true must not change rendered chart"

python3 - "$out_default" <<'PY' || fail "rendered chart bypass check failed"
import sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
found_migrate = False
for d in docs:
    if d["kind"] not in ("Deployment", "Job"):
        continue
    pod_spec = d["spec"]["template"]["spec"]
    for c in pod_spec["containers"]:
        env_names = [e["name"] for e in (c.get("env") or [])]
        assert "MIGRATE_ALLOW_STAGE_SKIP" not in env_names, (
            f"unexpected MIGRATE_ALLOW_STAGE_SKIP on {d['kind']}/{d['metadata']['name']} container {c['name']}"
        )
        cmd_args = list(c.get("command") or []) + list(c.get("args") or [])
        assert not any("--allow-stage-skip-to" in str(x) for x in cmd_args), (
            f"unexpected --allow-stage-skip-to on {d['kind']}/{d['metadata']['name']} container {c['name']}: {cmd_args}"
        )
        if d["kind"] == "Job" and d["metadata"]["name"] == "module-twenty-migrate" and c["name"] == "migrate":
            assert c.get("command") == ["sh", "/scripts/migrate.sh"], c.get("command")
            assert not c.get("args"), c.get("args")
            assert pod_spec.get("automountServiceAccountToken") is False
            found_migrate = True
assert found_migrate, "migrate hook container not found"
print("rendered chart exposes no stage-skip bypass")
PY

pass
