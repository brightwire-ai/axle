#!/usr/bin/env bash
# verify-sp.sh: the operator's side after the customer admin's paste. Signs in as <slug>-axle-terraform with the
# certificate from make-paste.sh, into its own az config directory, and waits until that identity can read the
# subscription (Azure RBAC replication) and holds its directory roles (Entra replication): Application
# Administrator and Groups Administrator by default, plus Privileged Role Administrator when
# AXLE_LEGACY_TERRAFORM_CONSENT is set (legacy Terraform consent).
#
#   verify-sp.sh <slug> <summary.json | ->     the JSON line bootstrap.sh printed ('-' reads it from stdin)
#
# Environment: AZURE_CONFIG_DIR (default ~/.azure-<slug>), AXLE_SP_DIR (default ~/.azure-<slug>/sp, holding
# <slug>-axle-terraform.pem = key + certificate), AXLE_PROPAGATION_TIMEOUT (default 900 s).
# Exit 0 when both checks pass, 1 otherwise.
set -euo pipefail

[ $# -eq 2 ] || { sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
SLUG=$1
[[ "$SLUG" =~ ^[a-z][a-z0-9-]{1,30}$ ]] || { echo "error: bad slug" >&2; exit 2; }
SUMMARY=$(if [ "$2" = - ]; then cat; else cat "$2"; fi)
DIR=${AXLE_SP_DIR:-$HOME/.azure-$SLUG/sp}
PEM="$DIR/$SLUG-axle-terraform.pem"
export AZURE_CONFIG_DIR=${AZURE_CONFIG_DIR:-$HOME/.azure-$SLUG}
TIMEOUT=${AXLE_PROPAGATION_TIMEOUT:-900}; SLEEP=${AXLE_PROPAGATION_SLEEP:-15}

get() { printf '%s' "$SUMMARY" | python3 -c 'import json, sys; v = json.load(sys.stdin).get(sys.argv[1]); print(v if v else "")' "$1"; }
TENANT=$(get tenantId); APP=$(get appId); SUB=$(get subscriptionId); SP=$(get servicePrincipalObjectId); THUMB=$(get certThumbprint)
for v in TENANT APP SUB SP THUMB; do
  [ -n "${!v}" ] || { echo "error: the summary has no ${v}; the admin's run was not complete" >&2; exit 1; }
done
[ -r "$PEM" ] || { echo "error: $PEM not found" >&2; exit 1; }
LOCAL=$(openssl x509 -in "$PEM" -noout -fingerprint -sha1 | sed 's/.*=//; s/://g' | tr '[:lower:]' '[:upper:]')
[ "$LOCAL" = "$THUMB" ] || { echo "error: $PEM is certificate $LOCAL, the admin uploaded $THUMB" >&2; exit 1; }

ERR=$(mktemp); trap 'rm -f "$ERR"' EXIT
wait_for() {  # wait_for DESC CMD...
  local desc=$1 start; shift
  start=$(date +%s)
  until "$@" >/dev/null 2>"$ERR"; do
    if [ $(( $(date +%s) - start )) -ge "$TIMEOUT" ]; then
      echo "error: $desc: not after ${TIMEOUT}s" >&2; sed 's/^/  az: /' "$ERR" | head -n 10 >&2; exit 1
    fi
    echo "  ... $desc: waiting for replication (retry in ${SLEEP}s)" >&2
    sleep "$SLEEP"
  done
  echo "  ok  $desc"
}

echo "verify $SLUG-axle-terraform ($APP) in tenant $TENANT, config $AZURE_CONFIG_DIR"
wait_for "sign in with certificate $THUMB" \
  az login --service-principal -u "$APP" --certificate "$PEM" --tenant "$TENANT" --allow-no-subscriptions --only-show-errors
wait_for "read subscription $SUB" az rest --method get --url "https://management.azure.com/subscriptions/$SUB?api-version=2022-12-01"
roles_ok() {
  az rest --method get -o json \
    --url "https://graph.microsoft.com/v1.0/roleManagement/directory/roleAssignments?\$filter=principalId%20eq%20'$SP'" \
    | python3 -c 'import json, os, sys
have = {a.get("roleDefinitionId") for a in json.load(sys.stdin).get("value", [])}
want = {"9b895d92-2cd3-44c7-9d02-a6ac2d5ea5c3", "fdd7a751-b60b-444a-984c-02652fe8fa1c"}
if os.environ.get("AXLE_LEGACY_TERRAFORM_CONSENT", "").lower() in ("1", "true", "yes"):
    want.add("e8611ab8-c189-46e8-94e1-60213ab1f814")
missing = want - have
if missing: sys.exit("missing directory roles: " + ", ".join(sorted(missing)))'
}
wait_for "directory roles on $SP" roles_ok
az account set --subscription "$SUB"
echo "ready: AZURE_CONFIG_DIR=$AZURE_CONFIG_DIR is $SLUG-axle-terraform on subscription $SUB"
