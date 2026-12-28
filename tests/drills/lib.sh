#!/usr/bin/env bash
# Shared helpers for the Phase 5 module drills (plan 7.3). Source, do not execute.
# Environment (no tenant names in this repo; the fleet supplies them):
#   SLUG            tenant slug (e.g. the canary)
#   FLEET_DIR       checkout of the fleet repo on a branch you may push
#   MODULE          module name (planka | twenty)
#   MODULE_HOST     public hostname of the module for this tenant
#   KUBECONFIG      cluster credentials (read-only use plus port-forward)
#   GH_TOKEN        GitHub App token for fleet PRs (gh)
set -euo pipefail
: "${SLUG:?}" "${FLEET_DIR:?}" "${MODULE:?}"
NS="spoke-${SLUG}"
APP="spoke-${SLUG}-${MODULE}"
ARGOCD_NS="${ARGOCD_NS:-argocd}"
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
app_field() { kubectl -n "$ARGOCD_NS" get application "$APP" -o jsonpath="$1" 2>/dev/null || true; }
app_status() { printf '%s/%s/%s' "$(app_field '{.status.sync.status}')" "$(app_field '{.status.health.status}')" "$(app_field '{.status.operationState.phase}')"; }
app_revision() { app_field '{.status.sync.revisions[0]}'; }
wait_for() { # wait_for "<description>" <seconds> <command...>
  local what=$1 secs=$2; shift 2; local i
  for ((i=0; i<secs; i+=5)); do if "$@" >/dev/null 2>&1; then log "ok: $what (${i}s)"; return 0; fi; sleep 5; done
  log "TIMEOUT: $what"; return 1
}
hook_state() { # hook_state <hook> -> Complete|Failed|Running|absent
  local j="module-${MODULE}-$1" s
  s=$(kubectl -n "$NS" get job "$j" -o jsonpath='{.status.conditions[?(@.status=="True")].type}' 2>/dev/null || true)
  # shellcheck disable=SC2015  # third command runs when the && chain is false, including a failing middle command
  [ -n "$s" ] && printf '%s' "$s" || { kubectl -n "$NS" get job "$j" >/dev/null 2>&1 && printf Running || printf absent; }
}
hook_logs() { kubectl -n "$NS" logs "job/module-${MODULE}-$1" --tail="${2:-40}" 2>/dev/null || true; }
fleet_pr() { # fleet_pr <branch> <title> <body> ; commits whatever is staged in FLEET_DIR on a new branch from origin/main and opens the PR
  local branch=$1 title=$2 body=$3
  ( cd "$FLEET_DIR" && git checkout -q -B "$branch" && git commit -q -m "$title" -m "$body" && git push -q -u origin "$branch" \
    && gh pr create --fill --title "$title" --body "$body" | tail -1 | grep -oE '[0-9]+$' > "/tmp/drill-pr-$MODULE" \
    && log "fleet PR #$(cat "/tmp/drill-pr-$MODULE") opened for $branch" )
}
# Branch protection: required checks + up-to-date branch, no auto-merge. Poll, update the branch when
# BEHIND, squash-merge when CLEAN; fail loudly on a failed check.
fleet_wait_merged() { # fleet_wait_merged <pr-number>
  local n=$1 i j s m p f
  for i in $(seq 1 100); do
    j=$(gh pr view "$n" --json state,mergeStateStatus,statusCheckRollup --jq '{s:.state,m:.mergeStateStatus,pending:([.statusCheckRollup[]|select(.status!="COMPLETED")]|length),failed:([.statusCheckRollup[]|select(.conclusion!=null and .conclusion!="SUCCESS" and .conclusion!="NEUTRAL" and .conclusion!="SKIPPED" and .conclusion!="")]|length)}' 2>/dev/null)
    s=$(jq -r .s <<<"$j"); m=$(jq -r .m <<<"$j"); p=$(jq -r .pending <<<"$j"); f=$(jq -r .failed <<<"$j")
    [ "$s" = MERGED ] && { log "fleet PR #$n merged"; ( cd "$FLEET_DIR" && git checkout -q --detach && git fetch -q origin main ); return 0; }
    if [ "$f" != 0 ] && [ -n "$f" ]; then log "fleet PR #$n has failed checks"; gh pr checks "$n"; return 1; fi
    if [ "$m" = BEHIND ]; then gh pr update-branch "$n" >/dev/null 2>&1; sleep 20; continue; fi
    if [ "$p" = 0 ] && [ "$m" = CLEAN ]; then gh pr merge "$n" --squash --delete-branch >/dev/null 2>&1 && continue; fi
    sleep 15
  done
  log "fleet PR #$n: timeout"; return 1
}
