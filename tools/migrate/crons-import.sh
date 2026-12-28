#!/usr/bin/env bash
# crons-import.sh <slug> [--repo <path>] [--file crons.yaml] [--dry-run] [--prune] [--no-restart-check]
#
# Declares a spoke's standing gateway cron jobs from git. Every spoke keeps a `crons.yaml` at the root
# of its tenant content repository (brightwire-ai/<slug>-content); this tool converges the OpenClaw
# cron jobs on the spoke gateway to that file, by `declarationKey`, through `openclaw cron` in the
# gateway container (the same command a human uses, docs/runbooks/spoke-wiki.md 6):
#
#   - a declared job that does not exist          -> `openclaw cron add`
#   - a declared job whose settings differ         -> `openclaw cron edit <id>`
#   - an existing job under `declarationPrefix` that is no longer declared -> disabled (or removed
#     with --prune); jobs without our prefix (heartbeats, memory-core, hand-made) are never touched
#
# Every job is an isolated, light-context agent turn with an explicit owner persona, message, timeout
# and `--no-deliver` unless `deliver` names a channel target (cron-job-authoring skill rules; an
# isolated cron inherits no chat route and fails closed on delivery otherwise). The description is
# prefixed with the cost tags the skill requires. Nothing here names a tenant; the file does.
#
# crons.yaml (schema: tools/migrate/lib/crons.schema.json):
#   apiVersion: axle.dev/v1
#   kind: SpokeCrons
#   declarationPrefix: axle.<slug>.        # every declarationKey starts with it
#   jobs:
#     - name: mercury-books-sync           # gateway job name
#       declarationKey: axle.<slug>.finance.mercury-books-sync
#       agent: francisco-finance           # owner persona (must exist in the roster)
#       cron: "30 13 * * 1-5"              # or `every: 6h`
#       tz: America/Chicago
#       timeoutSeconds: 900
#       model: litellm/default             # optional budget lane
#       necessity: ops                     # keep_critical|ops|review|optional
#       costCenter: finance
#       deliver: none                      # or mattermost:channel:<id>
#       account: santiago_sales            # optional channel account id (multi-account bots) the
#                                          # announce is sent as (`--account`); needs a deliver
#                                          # target, ^[a-z0-9_-]+$; when set, compared to the
#                                          # live delivery.accountId (a change is an edit)
#       enabled: true
#       description: one sentence
#       message: |                         # the agent turn
#         ...
#
# Idempotent; prints a plan first; --dry-run stops there. Nothing is printed that a message could not
# say (messages are not secrets; a message that contains a credential is rejected by redact()).
set -euo pipefail
. "$(dirname "$0")/lib/common.sh"
require_slug "${1:-}"; shift || true
REPO=""; FILE="crons.yaml"; DRY=0; PRUNE=0
while [ $# -gt 0 ]; do case "$1" in
  --repo) REPO="$2"; shift 2 ;;
  --file) FILE="$2"; shift 2 ;;
  --dry-run) DRY=1; shift ;;
  --prune) PRUNE=1; shift ;;
  *) die "unknown flag $1" ;;
esac; done
need kubectl python3
[ -n "$REPO" ] || REPO="${CONTENT_REPOS_DIR:-$HOME}/${SLUG}-content"
SPEC="$REPO/$FILE"
[ -f "$SPEC" ] || die "no $SPEC (the tenant content repository declares its crons in $FILE)"
step "crons for spoke '$SLUG' from $SPEC ($AXLE_NS)"

# 1. Validate and normalize the declaration (python: yaml -> json list, schema checks).
PLAN_JSON=$(python3 "$LIB_DIR/crons-plan.py" --slug "$SLUG" --spec "$SPEC") || die "crons.yaml invalid"
PREFIX=$(jq -r '.declarationPrefix' <<<"$PLAN_JSON")
COUNT=$(jq -r '.jobs | length' <<<"$PLAN_JSON")
log "declared: $COUNT job(s) under $PREFIX"

# 2. Current jobs on the gateway (read).
POD=$(axle_gateway_pod) || die "no gateway pod in $AXLE_NS"
CURRENT=$(axle_kubectl -n "$AXLE_NS" exec "$POD" -c gateway -- sh -c 'openclaw cron list --all --json 2>/dev/null' | python3 -c 'import sys,json; s=sys.stdin.read(); i=s.find("{"); print(json.dumps(json.loads(s[i:]).get("jobs",[])))')
log "gateway: $(jq 'length' <<<"$CURRENT") job(s); $(jq --arg p "$PREFIX" '[.[] | select((.declarationKey // "") | startswith($p))] | length' <<<"$CURRENT") under $PREFIX"

# 3. Diff -> actions (python decides add/edit/keep/disable; emits argv arrays, never a shell string).
ACTIONS=$(python3 "$LIB_DIR/crons-plan.py" --slug "$SLUG" --spec "$SPEC" --current <(printf '%s' "$CURRENT") --actions --prune "$PRUNE")
printf '%s\n' "$ACTIONS" | jq -r '.[] | "\(.op)\t\(.name)\t\(.declarationKey)\t\(.reason // "")"' | column -t -s $'\t' | redact | tee -a "$LOG_FILE" >&2
[ "$DRY" = 1 ] && { log "dry run: no change applied"; exit 0; }

# 4. Apply, one `openclaw cron` per action, argv passed through exec -i as a JSON array (no shell
#    interpolation of the message inside the pod).
n=$(jq 'length' <<<"$ACTIONS"); applied=0
for ((k=0; k<n; k++)); do
  op=$(jq -r ".[$k].op" <<<"$ACTIONS"); [ "$op" = keep ] && continue
  argv=$(jq -c ".[$k].argv" <<<"$ACTIONS")
  out=$(printf '%s' "$argv" | axle_kubectl -n "$AXLE_NS" exec -i "$POD" -c gateway -- node -e '
    const {spawnSync}=require("node:child_process"); let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      const argv=JSON.parse(s); const r=spawnSync("openclaw",argv,{encoding:"utf8"});
      process.stdout.write((r.stdout||"")+(r.stderr||"")); process.exit(r.status??1);});' 2>&1) || { warn "$op $(jq -r ".[$k].name" <<<"$ACTIONS") failed: $(printf '%s' "$out" | tail -3)"; continue; }
  applied=$((applied+1)); log "$op $(jq -r ".[$k].name" <<<"$ACTIONS"): ok"
done
log "applied $applied action(s); verify with: kubectl -n $AXLE_NS exec deploy/gateway -c gateway -- openclaw cron list"
