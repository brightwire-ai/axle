#!/bin/sh
# Twenty schema migration hook: Sync wave -1, the Twenty image, the module identity.
# Twenty's image entrypoint runs `database:init:prod` on an empty database, then
# `command:prod upgrade` between two cache flushes, and turns every failure into a
# warning ("Upgrade completed with errors", then "Successfully migrated DB!"). A
# GitOps hook needs the opposite, so this script replays the same sequence under
# `set -e` and adds three checks:
#   1. before anything runs, `upgrade:status` tells which Twenty last migrated the
#      database; a version newer than this image is refused. A restored dump cannot
#      be downgraded: tenant-c and tenant-d were restored from
#      v2.15.0 dumps under a v2.12.0 image (2026-09-21), the hook reported success
#      and /rest/* failed with "column FieldMetadataEntity.isCustom does not exist";
#   2. on an existing database that is not already up to date, a jump that skips a
#      documented staged-upgrade boundary (STAGE_BOUNDARIES; see
#      migrations/staged-upgrade-v2.15-to-v2.73.md) is refused before `upgrade`
#      runs. For the 2.24.0 boundary, completion is satisfied by db_max >= 2.24.0
#      or a completion marker row for 2.24.0 in axle_migrate.completed_stage. No
#      env var or chart value bypasses this guard; a manual one-off Job can pass
#      `--allow-stage-skip-to=<X.Y.Z>` matching the image version (logged as a
#      warning; never bypasses the downgrade guard);
#   3. afterwards the instance and every workspace must report "Up to date", and
#      only then is the image version recorded in axle_migrate.completed_stage.
# `database:migrate:prod` (run-instance-commands) is deliberately not called on an
# existing database: `upgrade` runs the same instance commands inside its sequence,
# and run-instance-commands refuses the cross-version jumps `upgrade` supports
# (every workspace must have completed the previous version first).
# Idempotent: Twenty records each upgrade step and skips the ones already applied.
set -eu
log() { printf '[module-migrate] %s\n' "$*"; }
: "${PG_DATABASE_URL:?}" "${APP_VERSION:?}"
cd /app/packages/twenty-server
image=${APP_VERSION#v}
# Intermediate stage boundaries from migrations/staged-upgrade-v2.15-to-v2.73.md.
STAGE_BOUNDARIES="2.24.0 2.35.0 2.45.0 2.55.0 2.69.0"
valid_xyz() {
  case "$1" in
    ""|*[!0-9.]*) return 1 ;;
  esac
  printf '%s\n' "$1" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+$'
}
strip() { sed "s/$(printf '\033')\[[0-9;]*m//g"; }
# newer A B: true when the numeric X.Y.Z part of version A is greater than B.
newer() { awk -v a="$1" -v b="$2" 'BEGIN { sub(/[-+].*$/, "", a); sub(/[-+].*$/, "", b); split(a, x, "."); split(b, y, "."); for (i = 1; i <= 3; i++) { if (x[i] + 0 > y[i] + 0) exit 0; if (x[i] + 0 < y[i] + 0) exit 1 } exit 1 }'; }
# summary <report>: the indented Summary block of an upgrade:status report (empty when the format is
# unknown); bounded because Nest logs shutdown noise after it ("Connection terminated" from a cron).
summary() { printf '%s\n' "$1" | awk '/^Summary/ { f = 1; print; next } f { if ($0 ~ /^  /) print; else exit }'; }
# up_to_date <summary>: the instance is up to date and no workspace is behind or failed.
up_to_date() {
  printf '%s\n' "$1" | grep -qE '^ *Instance: Up to date' || return 1
  ! printf '%s\n' "$1" | grep -qE '[1-9][0-9]* (behind|failed)'
}
# check_completed_stage <X.Y.Z>: sets marker_present=t if axle_migrate.completed_stage exists
# and has a row for that exact version, else f. Missing table means no marker; any psql error
# fails closed.
check_completed_stage() {
  stage_ver=$1
  marker_present=f
  valid_xyz "$stage_ver" || { log "ERROR: invalid stage version '$stage_ver'"; exit 1; }
  marker_table=$(psql -v ON_ERROR_STOP=1 -tAc "SELECT to_regclass('axle_migrate.completed_stage') IS NOT NULL" "$PG_DATABASE_URL") || {
    log "ERROR: failed to check axle_migrate.completed_stage table"
    exit 1
  }
  case "$marker_table" in
    t) ;;
    f) return 0 ;;
    *) log "ERROR: unexpected psql output checking axle_migrate.completed_stage: '$marker_table'"; exit 1 ;;
  esac
  marker_found=$(psql -v ON_ERROR_STOP=1 -tAc "SELECT EXISTS (SELECT 1 FROM axle_migrate.completed_stage WHERE version = '$stage_ver')" "$PG_DATABASE_URL") || {
    log "ERROR: failed to read axle_migrate.completed_stage for v$stage_ver"
    exit 1
  }
  case "$marker_found" in
    t|f) marker_present=$marker_found ;;
    *) log "ERROR: unexpected psql output reading axle_migrate.completed_stage for v$stage_ver: '$marker_found'"; exit 1 ;;
  esac
}
# record_completed_stage <X.Y.Z>: idempotently record completion in a dedicated schema.
record_completed_stage() {
  stage_ver=$1
  valid_xyz "$stage_ver" || { log "ERROR: refusing to record invalid stage version '$stage_ver'"; exit 1; }
  psql -v ON_ERROR_STOP=1 -q "$PG_DATABASE_URL" <<SQL || { log "ERROR: failed to record completion marker for v$stage_ver in axle_migrate.completed_stage"; exit 1; }
CREATE SCHEMA IF NOT EXISTS axle_migrate;
CREATE TABLE IF NOT EXISTS axle_migrate.completed_stage (
  version text PRIMARY KEY,
  completed_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO axle_migrate.completed_stage (version)
VALUES ('$stage_ver')
ON CONFLICT (version) DO NOTHING;
SQL
}

valid_xyz "$image" || { log "ERROR: APP_VERSION '$APP_VERSION' is not a valid X.Y.Z version"; exit 1; }

allow_stage_skip_to=""
for arg in "$@"; do
  case "$arg" in
    --allow-stage-skip-to=*)
      if [ -n "$allow_stage_skip_to" ]; then
        log "ERROR: duplicate --allow-stage-skip-to argument"
        exit 1
      fi
      allow_stage_skip_to=${arg#--allow-stage-skip-to=}
      if ! valid_xyz "$allow_stage_skip_to"; then
        log "ERROR: invalid --allow-stage-skip-to value '$allow_stage_skip_to' (expected X.Y.Z)"
        exit 1
      fi
      ;;
    *)
      log "ERROR: unknown argument '$arg'"
      exit 1
      ;;
  esac
done
if [ -n "$allow_stage_skip_to" ] && [ "$allow_stage_skip_to" != "$image" ]; then
  log "ERROR: --allow-stage-skip-to=$allow_stage_skip_to does not match image version $image"
  exit 1
fi

has_core=$(psql -v ON_ERROR_STOP=1 -tAc "SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'core')" "$PG_DATABASE_URL")
if [ "$has_core" = "f" ]; then
  log "empty database: yarn database:init:prod (schema setup, instance commands)"
  yarn database:init:prod
fi

# Redis (a wave -1 Deployment too) may still be starting: the first flush doubles as the wait.
i=0
until yarn command:prod cache:flush; do
  i=$((i + 1)); [ "$i" -lt 12 ] || { log "ERROR: cache:flush failed 12 times (Redis unreachable?)"; exit 1; }
  log "cache:flush failed, retrying in 10s ($i/12)"; sleep 10
done

before=$(yarn command:prod upgrade:status 2>&1 | strip)
db_max=""
for v in $(printf '%s\n' "$before" | awk '/^[ \t]*Inferred version:/ { v = $3; sub(/^v/, "", v); if (v ~ /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z._-]+)?(\+[0-9A-Za-z._-]+)?$/) print v }'); do
  if [ -z "$db_max" ] || newer "$v" "$db_max"; then db_max=$v; fi
done
[ -n "$db_max" ] || { printf '%s\n' "$before" | tail -30; log "ERROR: no 'Inferred version' in the upgrade:status output (format changed with this image?)"; exit 1; }
log "image $APP_VERSION; database last migrated by Twenty $db_max"
if newer "$db_max" "$image"; then
  log "ERROR: the database is ahead of the image (restored dump from a newer Twenty, or a rollback past a schema change). Twenty cannot downgrade: pin an image >= v$db_max (module.yaml spec.images, chart values image) or restore an older dump."
  exit 1
fi

before_summary=$(summary "$before")
if [ "$has_core" != "f" ] && { [ -z "$before_summary" ] || ! up_to_date "$before_summary"; }; then
  next_stage=""
  # shellcheck disable=SC2086  # STAGE_BOUNDARIES is a space-separated list of versions
  for stage in $STAGE_BOUNDARIES; do
    if newer "$stage" "$db_max" && newer "$image" "$stage"; then
      if [ "$stage" = "2.24.0" ]; then
        check_completed_stage "2.24.0"
        if [ "$marker_present" = "t" ]; then
          log "stage completion marker found in axle_migrate.completed_stage for v2.24.0; treating 2.24.0 boundary as reached"
          continue
        fi
      fi
      next_stage=$stage
      break
    fi
  done
  if [ -n "$next_stage" ]; then
    if [ -n "$allow_stage_skip_to" ] && [ "$allow_stage_skip_to" = "$image" ]; then
      log "WARNING: --allow-stage-skip-to=$allow_stage_skip_to; bypassing staged upgrade guard for database v$db_max -> image v$image (next allowed stage: v$next_stage)"
    elif [ "$next_stage" = "2.24.0" ]; then
      log "ERROR: refusing staged upgrade skip from database v$db_max to image v$image; next allowed stage is v$next_stage (no completion marker for v2.24.0 was found in axle_migrate.completed_stage; running the v2.24.0 stage records it). Pin values.image to the digest listed for v$next_stage in the plan's table (modules/twenty/migrations/staged-upgrade-v2.15-to-v2.73.md)."
      exit 1
    else
      log "ERROR: refusing staged upgrade skip from database v$db_max to image v$image; next allowed stage is v$next_stage. Pin values.image to the digest listed for v$next_stage in the plan's table (modules/twenty/migrations/staged-upgrade-v2.15-to-v2.73.md)."
      exit 1
    fi
  fi
fi

log "yarn command:prod upgrade (instance and workspace upgrade commands up to $APP_VERSION; idempotent)"
yarn command:prod upgrade
yarn command:prod cache:flush

after=$(yarn command:prod upgrade:status 2>&1 | strip)
s=$(summary "$after")
[ -n "$s" ] || { printf '%s\n' "$after" | tail -30; log "ERROR: no Summary in the upgrade:status output"; exit 1; }
printf '%s\n' "$s" | sed 's/^/[module-migrate] upgrade:status: /'
up_to_date "$s" || { printf '%s\n' "$after" | awk '/^Instance/ { f = 1 } f' | head -60; log "ERROR: instance or workspaces not up to date after the upgrade"; exit 1; }
record_completed_stage "$image"
log "twenty $APP_VERSION: schema up to date (recorded completion marker for v$image)"
