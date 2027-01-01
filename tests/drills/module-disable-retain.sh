#!/usr/bin/env bash
# Plan 7.3 "Module disable and retain": set enabled=false, expect pods gone while PVC, database,
# Secrets remain; re-enable and expect the data to be there.
#   SLUG=<slug> MODULE=planka MODULE_HOST=<host> FLEET_DIR=<fleet checkout (worktree of your own)> \
#   CHECK_URL=<url that must answer 200 with data> CHECK_HEADER="x-api-key: ..." (optional) \
#   tests/drills/module-disable-retain.sh
source "$(dirname "$0")/lib.sh"
: "${MODULE_HOST:?}"
MODULES_FILE="$FLEET_DIR/spokes/$SLUG/modules.yaml"
( cd "$FLEET_DIR" && git fetch -q origin main && git checkout -q --detach origin/main )
set_enabled() { python3 - "$MODULES_FILE" "$MODULE" "$1" <<'PY'
import sys, re
p, mod, val = sys.argv[1:4]
s = open(p).read()
pat = re.compile(rf'(  - name: {mod}\n    enabled: )(true|false)')
assert pat.search(s), f"entry {mod} not in the expected shape"
open(p, "w").write(pat.sub(rf'\g<1>{val}', s, count=1))
PY
( cd "$FLEET_DIR" && git add "spokes/$SLUG/modules.yaml" ); }
check() {
  [ -n "${CHECK_URL:-}" ] || return 1
  drill_write_header "${CHECK_HEADER:-x-drill: 1}"
  drill_curl -fsS -o /dev/null "$CHECK_URL"
}
inventory() { printf 'pods=%s pvc=%s externalsecrets=%s secrets=%s route=%s' \
  "$(kubectl -n "$NS" get pods -l axle.dev/module="$MODULE",axle.dev/module-hook!=true --no-headers 2>/dev/null | wc -l)" \
  "$(kubectl -n "$NS" get pvc -l axle.dev/module="$MODULE" --no-headers 2>/dev/null | wc -l)" \
  "$(kubectl -n "$NS" get externalsecret -l axle.dev/module="$MODULE" --no-headers 2>/dev/null | wc -l)" \
  "$(kubectl -n "$NS" get secret -l axle.dev/module="$MODULE" --no-headers 2>/dev/null | wc -l)" \
  "$(kubectl -n "$NS" get httproute -l axle.dev/module="$MODULE" --no-headers 2>/dev/null | wc -l)"; }
log "== 0. baseline: $(inventory); app $(app_status)"
check && log "data endpoint answers before disable"

log "== 1. disable"
set_enabled false
fleet_pr "drill/module-disable-$MODULE" "drill(${SLUG}): disable ${MODULE} (retain data, plan 7.3)" "Disable half of the module disable/retain drill."
fleet_wait_merged "$(cat "$DRILL_PR_FILE")"
wait_for "no running module pods" 600 bash -c "[ \"\$(kubectl -n $NS get pods -l axle.dev/module=$MODULE,axle.dev/module-hook!=true --no-headers 2>/dev/null | wc -l)\" = 0 ]"
log "disabled: $(inventory); app $(app_status)"
log "public hostname now: HTTP $(curl -s -o /dev/null -w '%{http_code}' "https://$MODULE_HOST/")"
log "database still there: $(gcloud sql databases list --instance "${SQL_INSTANCE:-axle-pg}" --format='value(name)' 2>/dev/null | grep -c "^${MODULE}_${SLUG//-/_}\$")"

log "== 2. re-enable"
( cd "$FLEET_DIR" && git checkout -q --detach origin/main )
set_enabled true
fleet_pr "drill/module-enable-$MODULE" "drill(${SLUG}): re-enable ${MODULE} (plan 7.3)" "Re-enable half of the module disable/retain drill."
fleet_wait_merged "$(cat "$DRILL_PR_FILE")"
wait_for "module Synced/Healthy again" 900 bash -c "[ \"\$(app_status)\" = Synced/Healthy/Succeeded ]"
log "re-enabled: $(inventory); app $(app_status)"
if [ -n "${CHECK_URL:-}" ]; then wait_for "data endpoint answers" 300 check && log "PASS: data present after re-enable"; fi
