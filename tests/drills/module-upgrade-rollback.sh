#!/usr/bin/env bash
# Plan 7.3 "Module upgrade and rollback": install at N, add data, upgrade to N+1 with the verification
# suite forced to fail; expect backup taken, migration ran, PostSync verify failed, rollback to N by
# fleet revert PR, data intact. Prints the observations; the operator records them as audit event
# drill.module-upgrade-rollback.completed through the Control API.
#
#   SLUG=<slug> MODULE=planka MODULE_HOST=<host> FLEET_DIR=<fleet checkout (worktree of your own)> \
#   NEXT_VERSION=<N+1 chart version already pushed to the registry> \
#   PLANKA_API_KEY_SECRET=<Secret Manager name of the tenant Planka API key (int--planka--<slug>--API_KEY)> \
#   tests/drills/module-upgrade-rollback.sh
source "$(dirname "$0")/lib.sh"
: "${MODULE_HOST:?}" "${NEXT_VERSION:?}"
MODULES_FILE="$FLEET_DIR/spokes/$SLUG/modules.yaml"
BASE_URL="https://${MODULE_HOST}"
( cd "$FLEET_DIR" && git fetch -q origin main && git checkout -q --detach origin/main )

log "== 0. baseline"
PREV_VERSION=$(app_revision); log "application $APP: $(app_status) revision $PREV_VERSION"

log "== 1. add data (module-specific)"
case "$MODULE" in
  planka)
    : "${PLANKA_API_KEY_SECRET:?}"
    KEY=$(gcloud secrets versions access latest --secret "$PLANKA_API_KEY_SECRET" | tr -d '\n')
    api() { curl -fsS -H "x-api-key: $KEY" -H 'Content-Type: application/json' "$@"; }
    NAME="drill-upgrade-$(date -u +%Y%m%dT%H%M%SZ)"
    PROJECT=$(api -X POST "$BASE_URL/api/projects" -d "$(jq -n --arg n "$NAME" '{name:$n, type:"private"}')" | jq -r .item.id)
    BOARD=$(api -X POST "$BASE_URL/api/projects/$PROJECT/boards" -d '{"name":"upgrade-drill-board","position":65536}' | jq -r .item.id)
    LIST=$(api -X POST "$BASE_URL/api/boards/$BOARD/lists" -d '{"name":"Todo","position":65536,"type":"active"}' | jq -r .item.id)
    CARD=$(api -X POST "$BASE_URL/api/lists/$LIST/cards" -d '{"name":"card before upgrade","position":65536,"type":"project"}' | jq -r .item.id)
    log "created project $PROJECT board $BOARD list $LIST card $CARD ($NAME)"
    check_data() { api "$BASE_URL/api/cards/$CARD" | jq -e --arg c "$CARD" '.item.id==$c and .item.name=="card before upgrade"' >/dev/null; }
    ;;
  *) log "no data seeding implemented for $MODULE; continuing"; check_data() { true; } ;;
esac
check_data && log "data readable before the upgrade"

log "== 2. fleet PR: pin $MODULE to $NEXT_VERSION with verify.forceFail=true"
python3 - "$MODULES_FILE" "$MODULE" "$NEXT_VERSION" <<'PY'
import sys, re
p, mod, ver = sys.argv[1:4]
s = open(p).read()
# Textual edit keeps the fleet's comments and yamllint indentation intact.
pat = re.compile(rf'(  - name: {mod}\n    enabled: true\n)(    values:\n)')
assert pat.search(s), f"entry {mod} not in the expected shape"
s = pat.sub(rf'\1    version: {ver}                 # drill: N+1 build (plan 7.3 module upgrade)\n\2      verify:\n        forceFail: true          # drill: PostSync verify must fail\n', s, count=1)
open(p, "w").write(s)
PY
( cd "$FLEET_DIR" && git add "spokes/$SLUG/modules.yaml" )
fleet_pr "drill/module-upgrade-$MODULE" "drill(${SLUG}): ${MODULE} ${PREV_VERSION} -> ${NEXT_VERSION} with verify.forceFail (plan 7.3)" \
  "Module upgrade drill: backup, migration, PostSync verify forced to fail. Reverted by the follow-up PR."
fleet_wait_merged "$(cat "/tmp/drill-pr-$MODULE")"

log "== 3. observe the sync"
wait_for "targetRevision $NEXT_VERSION" 600 bash -c "[ \"\$(app_field '{.spec.sources[0].targetRevision}')\" = '$NEXT_VERSION' ]"
wait_for "verify hook failed" 900 bash -c "[ \"\$(hook_state verify)\" = Failed ]"
log "backup: $(hook_logs backup 3 | grep written)"
log "migrate: $(hook_state migrate)"
log "verify: $(hook_logs verify 3 | tail -2 | tr '\n' ' ')"
log "application: $(app_status) msg: $(app_field '{.status.operationState.message}' | head -c 200)"

log "== 4. rollback: revert the fleet pin"
( cd "$FLEET_DIR" && git checkout -q --detach origin/main && git checkout -q origin/main~1 -- "spokes/$SLUG/modules.yaml" && git add "spokes/$SLUG/modules.yaml" )
fleet_pr "drill/module-rollback-$MODULE" "drill(${SLUG}): revert ${MODULE} to ${PREV_VERSION} (rollback)" "Rollback half of the module upgrade drill: the fleet pin goes back to N; Argo syncs the previous chart version."
fleet_wait_merged "$(cat "/tmp/drill-pr-$MODULE")"
wait_for "application back at $PREV_VERSION and Synced/Healthy" 900 bash -c "[ \"\$(app_revision)\" = '$PREV_VERSION' ] && [ \"\$(app_status)\" = Synced/Healthy/Succeeded ]"
log "verify after rollback: $(hook_logs verify 2 | tail -1)"

log "== 5. data intact?"
# shellcheck disable=SC2015  # third command runs when the && chain is false, including a failing middle command
check_data && log "PASS: data created before the upgrade is readable after the rollback" || { log "FAIL: data missing after rollback (restore from the backup: restore.fromObject)"; exit 1; }
