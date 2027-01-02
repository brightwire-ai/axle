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

# Unpredictable scratch files for the PR number and curl headers. Cleaned on exit.
DRILL_TMPDIR=$(mktemp -d "${TMPDIR:-/tmp}/drill.XXXXXX")
DRILL_PR_FILE=$(mktemp "$DRILL_TMPDIR/pr.XXXXXX")
DRILL_HEADER_FILE=$(mktemp "$DRILL_TMPDIR/header.XXXXXX")
chmod 600 "$DRILL_HEADER_FILE" "$DRILL_PR_FILE"
drill_cleanup() { rm -rf "${DRILL_TMPDIR:-}"; }
trap drill_cleanup EXIT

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

drill_write_header() { # drill_write_header "Name: value"
  printf '%s\n' "$1" > "$DRILL_HEADER_FILE"
}

# curl with the API key (or other secret header) read from DRILL_HEADER_FILE, never argv.
drill_curl() {
  curl -H @"$DRILL_HEADER_FILE" "$@"
}

drill_module_entry() { # drill_module_entry <modules.yaml> <module>
  python3 - "$1" "$2" <<'PY'
import re, sys
path, mod = sys.argv[1:3]
lines = open(path).read().splitlines(True)
start = None
pat = re.compile(rf"^  - name: {re.escape(mod)}\s*$")
for i, line in enumerate(lines):
    if pat.match(line):
        start = i
        break
if start is None:
    sys.stderr.write(f"entry {mod} not found in {path}\n")
    sys.exit(1)
end = len(lines)
for j in range(start + 1, len(lines)):
    if re.match(r"^  - name: ", lines[j]):
        end = j
        break
sys.stdout.write("".join(lines[start:end]))
PY
}

drill_replace_module_entry() { # drill_replace_module_entry <modules.yaml> <module> <entry-text>
  python3 - "$1" "$2" "$3" <<'PY'
import re, sys
path, mod, entry = sys.argv[1:4]
if not entry.endswith("\n"):
    entry += "\n"
lines = open(path).read().splitlines(True)
start = None
pat = re.compile(rf"^  - name: {re.escape(mod)}\s*$")
for i, line in enumerate(lines):
    if pat.match(line):
        start = i
        break
if start is None:
    sys.stderr.write(f"entry {mod} not found in {path}\n")
    sys.exit(1)
end = len(lines)
for j in range(start + 1, len(lines)):
    if re.match(r"^  - name: ", lines[j]):
        end = j
        break
open(path, "w").write("".join(lines[:start]) + entry + "".join(lines[end:]))
PY
}

# Restore only <module> to the recorded pre-upgrade entry. Abort when the current
# entry is no longer the recorded upgrade (main moved in a conflicting way).
drill_prepare_module_rollback() { # <modules.yaml> <module> <pre-entry> <post-entry> [upgrade-sha]
  local file=$1 mod=$2 pre=$3 post=$4 upgrade_sha=${5:-} current after
  current=$(drill_module_entry "$file" "$mod") || return 1
  if [ "$current" != "$post" ]; then
    log "abort: $mod entry on current main does not match the recorded upgrade"
    return 1
  fi
  if [ -n "$upgrade_sha" ]; then
    if ! git -C "$FLEET_DIR" merge-base --is-ancestor "$upgrade_sha" HEAD 2>/dev/null \
      && ! git -C "$FLEET_DIR" merge-base --is-ancestor "$upgrade_sha" origin/main 2>/dev/null; then
      log "abort: recorded upgrade commit $upgrade_sha is not an ancestor of current main"
      return 1
    fi
  fi
  drill_replace_module_entry "$file" "$mod" "$pre" || return 1
  after=$(drill_module_entry "$file" "$mod") || return 1
  if [ "$after" != "$pre" ]; then
    log "abort: rollback verification failed for $mod"
    return 1
  fi
}

drill_module_entry_at() { # drill_module_entry_at <git-rev> <path-in-repo> <module>
  local rev=$1 path=$2 mod=$3 tmp
  tmp=$(mktemp "$DRILL_TMPDIR/modules.XXXXXX")
  git -C "$FLEET_DIR" show "$rev:$path" > "$tmp"
  drill_module_entry "$tmp" "$mod"
}

fleet_pr() { # fleet_pr <branch> <title> <body> ; commits whatever is staged in FLEET_DIR on a new branch from origin/main and opens the PR
  local branch=$1 title=$2 body=$3
  ( cd "$FLEET_DIR" && git checkout -q -B "$branch" && git commit -q -m "$title" -m "$body" && git push -q -u origin "$branch" \
    && gh pr create --fill --title "$title" --body "$body" | tail -1 | grep -oE '[0-9]+$' > "$DRILL_PR_FILE" \
    && log "fleet PR #$(cat "$DRILL_PR_FILE") opened for $branch" )
}
# Branch protection: required checks + up-to-date branch, no auto-merge. Poll, update the branch when
# BEHIND, squash-merge when CLEAN; fail loudly on a failed check.
fleet_wait_merged() { # fleet_wait_merged <pr-number>
  local n=$1 i j s m p f
  for i in $(seq 1 100); do
    j=$(gh pr view "$n" --json state,mergeStateStatus,statusCheckRollup --jq '{s:.state,m:.mergeStateStatus,pending:([.statusCheckRollup[]|select(.status!="COMPLETED")]|length),failed:([.statusCheckRollup[]|select(.conclusion!=null and .conclusion!="SUCCESS" and .conclusion!="NEUTRAL" and .conclusion!="SKIPPED" and .conclusion!="")]|length)}' 2>/dev/null)
    s=$(jq -r .s <<<"$j"); m=$(jq -r .m <<<"$j"); p=$(jq -r .pending <<<"$j"); f=$(jq -r .failed <<<"$j")
    [ "$s" = MERGED ] && {
      FLEET_LAST_MERGE_SHA=$(gh pr view "$n" --json mergeCommit --jq '.mergeCommit.oid // empty')
      log "fleet PR #$n merged${FLEET_LAST_MERGE_SHA:+ ($FLEET_LAST_MERGE_SHA)}"
      ( cd "$FLEET_DIR" && git checkout -q --detach && git fetch -q origin main )
      return 0
    }
    if [ "$f" != 0 ] && [ -n "$f" ]; then log "fleet PR #$n has failed checks"; gh pr checks "$n"; return 1; fi
    if [ "$m" = BEHIND ]; then gh pr update-branch "$n" >/dev/null 2>&1; sleep 20; continue; fi
    if [ "$p" = 0 ] && [ "$m" = CLEAN ]; then
      if declare -F fleet_pre_merge_check >/dev/null; then
        fleet_pre_merge_check "$n" || { log "fleet PR #$n: pre-merge verification failed"; return 1; }
      fi
      gh pr merge "$n" --squash --delete-branch >/dev/null 2>&1 && continue
    fi
    sleep 15
  done
  log "fleet PR #$n: timeout"; return 1
}
