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
printf '%s\n' "${STUB_HAS_CORE:-t}"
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
      printf '\n\033[1mAPP_VERSION: %s\033[0m\n\n' "$ver"
      printf '\033[1mInstance\033[0m\n'
      printf '  Inferred version: %s\n' "$ver"
      printf '  Status:           \033[32mUp to date\033[0m\n\n'
      printf '\033[1mSummary\033[0m\n'
      printf '  Instance: \033[32mUp to date\033[0m\n'
      if [ "${STUB_NO_WORKSPACES:-0}" = "1" ]; then
        printf '  No workspaces\n'
      else
        printf '  Workspaces: \033[32m1 up to date\033[0m, \033[33m0 behind\033[0m, \033[31m0 failed\033[0m (1 total)\n'
      fi
      printf '\nConnection terminated unexpectedly\n'
    else
      cat "$STUB_BEFORE_FILE"
    fi
    exit 0
    ;;
  "command:prod upgrade")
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

run_migrate() {
  local has_core=$1 app_ver=$2 allow_skip=$3 no_ws=${4:-0}
  rm -f "$tmp/yarn.log" "$tmp/upgraded" "$tmp/out.txt"
  : > "$tmp/yarn.log"
  local rc=0
  if [ "$allow_skip" = "__UNSET__" ]; then
    env -u MIGRATE_ALLOW_STAGE_SKIP \
      PATH="$tmp/bin:$PATH" \
      PG_DATABASE_URL="postgres://stub@localhost:5432/twenty" \
      APP_VERSION="$app_ver" \
      STUB_HAS_CORE="$has_core" \
      STUB_NO_WORKSPACES="$no_ws" \
      STUB_YARN_LOG="$tmp/yarn.log" \
      STUB_BEFORE_FILE="$tmp/before.txt" \
      STUB_UPGRADED_FILE="$tmp/upgraded" \
      sh "$tmp/migrate.sh" > "$tmp/out.txt" 2>&1 || rc=$?
  else
    PATH="$tmp/bin:$PATH" \
      PG_DATABASE_URL="postgres://stub@localhost:5432/twenty" \
      APP_VERSION="$app_ver" \
      MIGRATE_ALLOW_STAGE_SKIP="$allow_skip" \
      STUB_HAS_CORE="$has_core" \
      STUB_NO_WORKSPACES="$no_ws" \
      STUB_YARN_LOG="$tmp/yarn.log" \
      STUB_BEFORE_FILE="$tmp/before.txt" \
      STUB_UPGRADED_FILE="$tmp/upgraded" \
      sh "$tmp/migrate.sh" > "$tmp/out.txt" 2>&1 || rc=$?
  fi
  return "$rc"
}

assert_upgrade_called() {
  grep -Fxq "command:prod upgrade" "$tmp/yarn.log" || fail "$1: expected yarn command:prod upgrade to be called"
}

assert_upgrade_not_called() {
  ! grep -Fxq "command:prod upgrade" "$tmp/yarn.log" || fail "$1: yarn command:prod upgrade must not be called"
}

# 1. Direct jump 2.15.0 -> 2.73.0 is refused without calling upgrade.
write_status "$tmp/before.txt" "2.73.0" "2.15.0" "behind" "2.15.0"
rc=0; run_migrate "t" "v2.73.0" "false" || rc=$?
assert_eq "$rc" 1 "direct 2.15.0 -> 2.73.0 must exit 1"
assert_upgrade_not_called "direct 2.15.0 -> 2.73.0"
assert_grep '2\.15\.0' "$tmp/out.txt" "direct skip error names DB version"
assert_grep '2\.73\.0' "$tmp/out.txt" "direct skip error names image version"
assert_grep 'v2\.24\.0' "$tmp/out.txt" "direct skip error names next allowed stage"
assert_grep 'staged-upgrade-v2\.15-to-v2\.73\.md' "$tmp/out.txt" "direct skip error points to plan"
assert_grep 'values\.image.*digest' "$tmp/out.txt" "direct skip error directs operator to pin values.image to the stage digest"
assert_grep 'table' "$tmp/out.txt" "direct skip error references the plan table"
assert_grep 'migrate\.allowStageSkip' "$tmp/out.txt" "direct skip error mentions opt-out"

# 2. Every documented single hop is allowed.
for hop in \
  "2.15.0:2.24.0" \
  "2.24.0:2.35.0" \
  "2.35.0:2.45.0" \
  "2.45.0:2.55.0" \
  "2.55.0:2.69.0" \
  "2.69.0:2.73.0"; do
  from=${hop%:*}
  to=${hop#*:}
  write_status "$tmp/before.txt" "$to" "$from" "behind" "$from"
  rc=0; run_migrate "t" "v$to" "false" || rc=$?
  assert_eq "$rc" 0 "documented hop $from -> $to must succeed (output: $(cat "$tmp/out.txt"))"
  assert_upgrade_called "documented hop $from -> $to"
done

# 2b. Documented hop with zero workspaces (e.g. 2.69.0 -> 2.73.0) is allowed.
write_status "$tmp/before.txt" "2.73.0" "2.69.0" "behind"
rc=0; run_migrate "t" "v2.73.0" "false" "1" || rc=$?
assert_eq "$rc" 0 "documented hop 2.69.0 -> 2.73.0 with no workspaces must succeed"
assert_upgrade_called "documented hop 2.69.0 -> 2.73.0 with no workspaces"

# 3. Intermediate stage skips (2.24 -> 2.45, 2.55 -> 2.73) are refused without calling upgrade.
write_status "$tmp/before.txt" "2.45.0" "2.24.0" "behind" "2.24.0"
rc=0; run_migrate "t" "v2.45.0" "false" || rc=$?
assert_eq "$rc" 1 "skip 2.24.0 -> 2.45.0 must exit 1"
assert_upgrade_not_called "skip 2.24.0 -> 2.45.0"
assert_grep '2\.24\.0' "$tmp/out.txt" "2.24 -> 2.45 error names DB version"
assert_grep '2\.45\.0' "$tmp/out.txt" "2.24 -> 2.45 error names image version"
assert_grep 'v2\.35\.0' "$tmp/out.txt" "2.24 -> 2.45 error names next stage v2.35.0"

write_status "$tmp/before.txt" "2.73.0" "2.55.0" "behind" "2.55.0"
rc=0; run_migrate "t" "v2.73.0" "false" || rc=$?
assert_eq "$rc" 1 "skip 2.55.0 -> 2.73.0 must exit 1"
assert_upgrade_not_called "skip 2.55.0 -> 2.73.0"
assert_grep 'v2\.69\.0' "$tmp/out.txt" "2.55 -> 2.73 error names next stage v2.69.0"

# 4. Highest inferred version drives the guard: after a complete v2.24.0 hop, v2.35.0
#    can report Instance 2.23.0 and Workspace 2.24.0; advancing to 2.35.0 is allowed,
#    while skipping ahead to 2.45.0 from that same pair is refused (next stage v2.35.0).
write_status "$tmp/before.txt" "2.35.0" "2.23.0" "behind" "2.24.0"
rc=0; run_migrate "t" "v2.35.0" "false" || rc=$?
assert_eq "$rc" 0 "instance 2.23.0 + workspace 2.24.0 -> 2.35.0 must succeed (output: $(cat "$tmp/out.txt"))"
assert_upgrade_called "instance 2.23.0 + workspace 2.24.0 -> 2.35.0"
assert_grep 'image v2\.35\.0; database last migrated by Twenty 2\.24\.0' "$tmp/out.txt" "single log line reports highest inferred version 2.24.0"

write_status "$tmp/before.txt" "2.45.0" "2.23.0" "behind" "2.24.0"
rc=0; run_migrate "t" "v2.45.0" "false" || rc=$?
assert_eq "$rc" 1 "instance 2.23.0 + workspace 2.24.0 -> 2.45.0 must exit 1"
assert_upgrade_not_called "instance 2.23.0 + workspace 2.24.0 -> 2.45.0"
assert_grep '2\.24\.0' "$tmp/out.txt" "2.23.0/2.24.0 -> 2.45.0 error names highest inferred version 2.24.0"
assert_grep '2\.45\.0' "$tmp/out.txt" "2.23.0/2.24.0 -> 2.45.0 error names image version 2.45.0"
assert_grep 'v2\.35\.0' "$tmp/out.txt" "2.23.0/2.24.0 -> 2.45.0 error names next stage v2.35.0"

# 4b. Zero-workspace database that completed v2.24.0 is reported by v2.35.0 as 2.23.0 only:
#     the 2.24.0 boundary uses a 2.23.0 floor for the skip check only, without changing
#     later boundaries or the downgrade guard.
write_status "$tmp/before.txt" "2.35.0" "2.23.0" "behind"
rc=0; run_migrate "t" "v2.35.0" "false" "1" || rc=$?
assert_eq "$rc" 0 "2.23.0 alone -> 2.35.0 must succeed (output: $(cat "$tmp/out.txt"))"
assert_upgrade_called "2.23.0 alone -> 2.35.0"
assert_grep 'image v2\.35\.0; database last migrated by Twenty 2\.23\.0' "$tmp/out.txt" "2.23.0 alone log line reports 2.23.0"

write_status "$tmp/before.txt" "2.45.0" "2.23.0" "behind"
rc=0; run_migrate "t" "v2.45.0" "false" "1" || rc=$?
assert_eq "$rc" 1 "2.23.0 alone -> 2.45.0 must exit 1"
assert_upgrade_not_called "2.23.0 alone -> 2.45.0"
assert_grep '2\.23\.0' "$tmp/out.txt" "2.23.0 -> 2.45.0 error names DB version 2.23.0"
assert_grep '2\.45\.0' "$tmp/out.txt" "2.23.0 -> 2.45.0 error names image version 2.45.0"
assert_grep 'v2\.35\.0' "$tmp/out.txt" "2.23.0 -> 2.45.0 error names next stage v2.35.0"

write_status "$tmp/before.txt" "2.35.0" "2.22.0" "behind"
rc=0; run_migrate "t" "v2.35.0" "false" "1" || rc=$?
assert_eq "$rc" 1 "2.22.0 -> 2.35.0 must exit 1"
assert_upgrade_not_called "2.22.0 -> 2.35.0"
assert_grep '2\.22\.0' "$tmp/out.txt" "2.22.0 -> 2.35.0 error names DB version 2.22.0"
assert_grep '2\.35\.0' "$tmp/out.txt" "2.22.0 -> 2.35.0 error names image version 2.35.0"
assert_grep 'v2\.24\.0' "$tmp/out.txt" "2.22.0 -> 2.35.0 error names next stage v2.24.0"

write_status "$tmp/before.txt" "2.23.0" "2.24.0" "behind"
rc=0; run_migrate "t" "v2.23.0" "false" "1" || rc=$?
assert_eq "$rc" 1 "downgrade 2.24.0 -> 2.23.0 must still exit 1"
assert_upgrade_not_called "downgrade 2.24.0 -> 2.23.0"
assert_grep 'cannot downgrade' "$tmp/out.txt" "downgrade 2.24.0 -> 2.23.0 error message"

# 5. Fresh database (has_core=f) goes straight to v2.73.0 without being blocked.
write_status "$tmp/before.txt" "2.73.0" "2.73.0" "up_to_date"
rc=0; run_migrate "f" "v2.73.0" "false" "1" || rc=$?
assert_eq "$rc" 0 "fresh DB to v2.73.0 must succeed"
grep -Fxq "database:init:prod" "$tmp/yarn.log" || fail "fresh DB must run database:init:prod"
assert_upgrade_called "fresh DB to v2.73.0"

# 5b. Even if post-init upgrade:status reported a lagging version, has_core=f still exempts it from the stage guard.
write_status "$tmp/before.txt" "2.73.0" "2.15.0" "behind"
rc=0; run_migrate "f" "v2.73.0" "false" "1" || rc=$?
assert_eq "$rc" 0 "fresh DB must be exempt from stage guard"
assert_upgrade_called "fresh DB lagging status"

# 6. Re-sync where pre-upgrade Summary is already up to date is exempt from the staged-upgrade guard.
write_status "$tmp/before.txt" "2.73.0" "2.73.0" "up_to_date" "2.73.0"
rc=0; run_migrate "t" "v2.73.0" "false" || rc=$?
assert_eq "$rc" 0 "up-to-date re-sync at v2.73.0 must succeed"
assert_upgrade_called "up-to-date re-sync at v2.73.0"

# 6b. Up-to-date pre-upgrade Summary is exempt from the staged-upgrade guard even if inferred version lagged (e.g. command-free release).
write_status "$tmp/before.txt" "2.73.0" "2.15.0" "up_to_date" "2.15.0"
rc=0; run_migrate "t" "v2.73.0" "false" || rc=$?
assert_eq "$rc" 0 "up-to-date Summary must be exempt from stage guard"
assert_upgrade_called "up-to-date Summary lagging inferred version"

# 7. Upgrades beyond 2.73.0 that cross no boundary are allowed.
write_status "$tmp/before.txt" "2.74.0" "2.73.0" "behind" "2.73.0"
rc=0; run_migrate "t" "v2.74.0" "false" || rc=$?
assert_eq "$rc" 0 "post-2.73 upgrade 2.73.0 -> 2.74.0 must succeed"
assert_upgrade_called "2.73.0 -> 2.74.0"

write_status "$tmp/before.txt" "2.90.0" "2.73.0" "behind" "2.73.0"
rc=0; run_migrate "t" "v2.90.0" "false" || rc=$?
assert_eq "$rc" 0 "post-2.73 upgrade 2.73.0 -> 2.90.0 must succeed"
assert_upgrade_called "2.73.0 -> 2.90.0"

# 8. Explicit opt-out: only exact "true" bypasses the guard and logs a warning.
write_status "$tmp/before.txt" "2.73.0" "2.15.0" "behind" "2.15.0"
rc=0; run_migrate "t" "v2.73.0" "true" || rc=$?
assert_eq "$rc" 0 "opt-out MIGRATE_ALLOW_STAGE_SKIP=true must allow 2.15.0 -> 2.73.0"
assert_upgrade_called "opt-out 2.15.0 -> 2.73.0"
assert_grep 'WARNING:.*allowStageSkip' "$tmp/out.txt" "opt-out bypass must be logged"

for bad_val in "__UNSET__" "" "false" "TRUE" "True" "1" "yes" "true "; do
  write_status "$tmp/before.txt" "2.73.0" "2.15.0" "behind" "2.15.0"
  rc=0; run_migrate "t" "v2.73.0" "$bad_val" || rc=$?
  assert_eq "$rc" 1 "non-exact MIGRATE_ALLOW_STAGE_SKIP='$bad_val' must still refuse"
  assert_upgrade_not_called "non-exact MIGRATE_ALLOW_STAGE_SKIP='$bad_val'"
done

# 9. Downgrade is still refused, even when MIGRATE_ALLOW_STAGE_SKIP=true.
write_status "$tmp/before.txt" "2.69.0" "2.73.0" "behind" "2.73.0"
rc=0; run_migrate "t" "v2.69.0" "false" || rc=$?
assert_eq "$rc" 1 "downgrade 2.73.0 -> 2.69.0 must exit 1"
assert_upgrade_not_called "downgrade 2.73.0 -> 2.69.0"
assert_grep 'cannot downgrade' "$tmp/out.txt" "downgrade error message"

write_status "$tmp/before.txt" "2.69.0" "2.73.0" "behind" "2.73.0"
rc=0; run_migrate "t" "v2.69.0" "true" || rc=$?
assert_eq "$rc" 1 "downgrade must remain refused with MIGRATE_ALLOW_STAGE_SKIP=true"
assert_upgrade_not_called "downgrade with allowStageSkip=true"

# 9b. Upstream v2.35+ downgrade where Instance reports "unknown" and Workspace reports the newer version.
write_status "$tmp/before.txt" "2.73.0" "unknown" "behind" "2.74.0"
rc=0; run_migrate "t" "v2.73.0" "false" || rc=$?
assert_eq "$rc" 1 "downgrade with Instance unknown + Workspace 2.74.0 must exit 1"
assert_upgrade_not_called "downgrade unknown + 2.74.0"

# 9c. All-unknown inferred version (0 workspaces on a newer DB) fails closed.
write_status "$tmp/before.txt" "2.73.0" "unknown" "behind"
rc=0; run_migrate "t" "v2.73.0" "false" "1" || rc=$?
assert_eq "$rc" 1 "all-unknown inferred version must fail closed"
assert_upgrade_not_called "all-unknown inferred version"

# 9d. Pre-release inferred versions (e.g. 2.74.0-rc.1) compare on the numeric part so the downgrade guard stays enforced.
write_status "$tmp/before.txt" "2.73.0" "2.74.0-rc.1" "behind" "2.74.0-rc.1"
rc=0; run_migrate "t" "v2.73.0" "false" || rc=$?
assert_eq "$rc" 1 "pre-release downgrade 2.74.0-rc.1 -> 2.73.0 must exit 1"
assert_upgrade_not_called "pre-release downgrade 2.74.0-rc.1 -> 2.73.0"
assert_grep 'cannot downgrade' "$tmp/out.txt" "pre-release downgrade must trigger downgrade guard, not parse failure"

# 9e. Pre-release Workspace version alongside Instance "unknown" or an older Instance version still triggers the downgrade guard.
write_status "$tmp/before.txt" "2.73.0" "unknown" "behind" "2.74.0-rc.1"
rc=0; run_migrate "t" "v2.73.0" "false" || rc=$?
assert_eq "$rc" 1 "downgrade with Instance unknown + Workspace 2.74.0-rc.1 must exit 1"
assert_upgrade_not_called "downgrade unknown + 2.74.0-rc.1"
assert_grep 'cannot downgrade' "$tmp/out.txt" "unknown + 2.74.0-rc.1 must trigger downgrade guard"

write_status "$tmp/before.txt" "2.73.0" "2.73.0" "behind" "2.74.0-rc.1"
rc=0; run_migrate "t" "v2.73.0" "false" || rc=$?
assert_eq "$rc" 1 "downgrade with Instance 2.73.0 + Workspace 2.74.0-rc.1 must exit 1"
assert_upgrade_not_called "downgrade 2.73.0 + 2.74.0-rc.1"
assert_grep 'cannot downgrade' "$tmp/out.txt" "2.73.0 + 2.74.0-rc.1 must trigger downgrade guard"

# 9f. Pre-release inferred version matching the image's numeric version is not a downgrade.
write_status "$tmp/before.txt" "2.74.0" "2.74.0-rc.1" "behind" "2.74.0-rc.1"
rc=0; run_migrate "t" "v2.74.0" "false" || rc=$?
assert_eq "$rc" 0 "pre-release 2.74.0-rc.1 -> 2.74.0 must succeed"
assert_upgrade_called "pre-release 2.74.0-rc.1 -> 2.74.0"

# 9g. Pre-release inferred version crossing a stage boundary is still refused by the staged-upgrade guard.
write_status "$tmp/before.txt" "2.73.0" "2.15.0-rc.1" "behind" "2.15.0-rc.1"
rc=0; run_migrate "t" "v2.73.0" "false" || rc=$?
assert_eq "$rc" 1 "pre-release stage skip 2.15.0-rc.1 -> 2.73.0 must exit 1"
assert_upgrade_not_called "pre-release stage skip 2.15.0-rc.1 -> 2.73.0"
assert_grep 'v2\.24\.0' "$tmp/out.txt" "pre-release stage skip error names next stage v2.24.0"

# 9h. strip() uses portable POSIX sed (no GNU \x1b escape) and strips ANSI escapes under sed --posix.
! grep -Fq '\x1b' "${MODULE_DIR}/migrations/migrate.sh" || fail "migrate.sh must not use GNU-only \\x1b in sed"
if sed --posix '' </dev/null >/dev/null 2>&1; then
  real_sed=$(command -v sed)
  cat > "$tmp/bin/sed" <<EOF
#!/bin/sh
exec "$real_sed" --posix "\$@"
EOF
  chmod +x "$tmp/bin/sed"
  write_status "$tmp/before.txt" "2.73.0" "2.69.0" "behind" "2.69.0"
  rc=0; run_migrate "t" "v2.73.0" "false" || rc=$?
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

# 11. Helm rendering & schema validation for migrate.allowStageSkip / MIGRATE_ALLOW_STAGE_SKIP.
skip_without_helm

out="$tmp/render-default.yaml"
render > "$out"
python3 - "$out" "false" <<'PY' || fail "MIGRATE_ALLOW_STAGE_SKIP default rendering check failed"
import sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
want = sys.argv[2]
found_migrate = False
for d in docs:
    if d["kind"] not in ("Deployment", "Job"):
        continue
    for c in d["spec"]["template"]["spec"]["containers"]:
        vals = [e for e in (c.get("env") or []) if e["name"] == "MIGRATE_ALLOW_STAGE_SKIP"]
        if d["kind"] == "Job" and d["metadata"]["name"] == "module-twenty-migrate" and c["name"] == "migrate":
            assert vals == [{"name": "MIGRATE_ALLOW_STAGE_SKIP", "value": want}], vals
            found_migrate = True
        else:
            assert not vals, f"unexpected MIGRATE_ALLOW_STAGE_SKIP on {d['kind']}/{d['metadata']['name']} container {c['name']}: {vals}"
assert found_migrate, "migrate hook container not found"
print(f"MIGRATE_ALLOW_STAGE_SKIP={want} rendered only on migrate hook")
PY

out_true="$tmp/render-true.yaml"
render --set migrate.allowStageSkip=true > "$out_true"
python3 - "$out_true" "true" <<'PY' || fail "MIGRATE_ALLOW_STAGE_SKIP=true rendering check failed"
import sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
want = sys.argv[2]
found_migrate = False
for d in docs:
    if d["kind"] not in ("Deployment", "Job"):
        continue
    for c in d["spec"]["template"]["spec"]["containers"]:
        vals = [e for e in (c.get("env") or []) if e["name"] == "MIGRATE_ALLOW_STAGE_SKIP"]
        if d["kind"] == "Job" and d["metadata"]["name"] == "module-twenty-migrate" and c["name"] == "migrate":
            assert vals == [{"name": "MIGRATE_ALLOW_STAGE_SKIP", "value": want}], vals
            found_migrate = True
        else:
            assert not vals, f"unexpected MIGRATE_ALLOW_STAGE_SKIP on {d['kind']}/{d['metadata']['name']} container {c['name']}: {vals}"
assert found_migrate, "migrate hook container not found"
print(f"MIGRATE_ALLOW_STAGE_SKIP={want} rendered only on migrate hook")
PY

# Boolean schema validation rejects non-boolean values for migrate.allowStageSkip.
if render --set-string migrate.allowStageSkip=true >/dev/null 2>&1; then
  fail "schema accepted string migrate.allowStageSkip='true'"
fi
if render --set migrate.allowStageSkip=yes >/dev/null 2>&1; then
  fail "schema accepted string migrate.allowStageSkip=yes"
fi
if render --set migrate.allowStageSkip=1 >/dev/null 2>&1; then
  fail "schema accepted integer migrate.allowStageSkip=1"
fi

pass
