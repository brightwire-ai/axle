#!/usr/bin/env bash
# bootstrap.sh: the customer admin's one paste in Azure Cloud Shell. It does, as the signed-in admin, what
# docs/runbooks/customer-admin-bootstrap.md otherwise asks them to click: the <slug>-axle subscription, the
# <slug>-axle-terraform app with the operator's public certificate, its service principal, two Entra directory
# roles by default (Application Administrator and Groups Administrator), Owner on the subscription with the
# recommended condition, a budget, and the resource providers Terraform uses. --legacy-terraform-consent also
# grants Privileged Role Administrator, which is only for entra_admin_consent_enabled = true. Every step reads
# first and changes only what is missing, so the same paste can run again. --check reads and changes nothing.
# The output ends with a JSON summary the admin sends back; it holds ids, never a secret.
#
# Usually run through the line tools/customer/make-paste.sh renders (this file is embedded in it), e.g.
#   bash bootstrap.sh --slug acme --cert-b64 <base64 DER or PEM> --thumbprint <sha1> --region eastus2 \
#     --budget-amount 1000 --budget-email it@acme.example [--billing-scope <invoice section id>] [--check]
#     [--legacy-terraform-consent]
# Exit codes: 0 done (or, with --check, nothing to change); 3 something is still to do (--check: would change;
# apply: the subscription is missing and needs the portal step); 1 error; 2 usage.
set -euo pipefail

VERSION="dev"   # make-paste.sh writes the axle commit here

# Built-in ids (identical in every tenant).
ROLE_APP_ADMIN=9b895d92-2cd3-44c7-9d02-a6ac2d5ea5c3       # Application Administrator
ROLE_GROUPS_ADMIN=fdd7a751-b60b-444a-984c-02652fe8fa1c    # Groups Administrator
ROLE_PRIV_ROLE_ADMIN=e8611ab8-c189-46e8-94e1-60213ab1f814 # Privileged Role Administrator
RBAC_OWNER=8e3af657-a8ff-443c-a75c-2fe8c4bcb635
RBAC_UAA=18d7d88d-d35e-4fb5-a5c3-7773c20a72d9             # User Access Administrator
RBAC_RBAC_ADMIN=f58310d9-a9f6-439a-9e8d-f62e7b41a168      # Role Based Access Control Administrator

# What terraform/azure creates (grep Microsoft.* under terraform/azure), plus Compute for the AKS nodes and
# Consumption for the budget. The azurerm provider would register these on the first apply; doing it here takes
# that wait out of the install.
PROVIDERS="Microsoft.BotService Microsoft.CognitiveServices Microsoft.Compute Microsoft.Consumption
Microsoft.ContainerRegistry Microsoft.ContainerService Microsoft.DBforMySQL Microsoft.DBforPostgreSQL
Microsoft.Insights Microsoft.KeyVault Microsoft.ManagedIdentity Microsoft.Network Microsoft.OperationalInsights
Microsoft.ServiceNetworking Microsoft.Storage"

GRAPH=https://graph.microsoft.com/v1.0
ARM=https://management.azure.com

usage() {
  sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'
  cat <<'EOF'

Flags (each also reads the environment variable in brackets):
  --slug S                 customer slug, lower case [AXLE_SLUG]
  --cert-b64 B64           operator's public certificate, base64 of DER or PEM [AXLE_CERT_B64]
  --cert-url URL           ... or fetched from this URL [AXLE_CERT_URL]
  --cert-file PATH         ... or read from this file [AXLE_CERT_FILE]
  --thumbprint HEX         SHA-1 thumbprint the operator expects; checked against the certificate [AXLE_THUMBPRINT]
  --region R               install region, recorded in the summary (default eastus2) [AXLE_REGION]
  --billing-scope ID       MCA invoice section id, to create the subscription [AXLE_BILLING_SCOPE]
  --billing-account A --billing-profile P --invoice-section I   ... or its three names
  --budget-amount N        monthly budget in the billing currency; omit to skip the budget [AXLE_BUDGET_AMOUNT]
  --budget-email LIST      comma-separated alert recipients, required with --budget-amount [AXLE_BUDGET_EMAIL]
  --github-org ORG         customer's GitHub organization, recorded in the summary [AXLE_GITHUB_ORG]
  --legacy-terraform-consent
                           also grant Privileged Role Administrator; only for
                           entra_admin_consent_enabled = true [AXLE_LEGACY_TERRAFORM_CONSENT]
  --check                  read only: report what would change, change nothing
  --yes                    do not ask before changing anything
EOF
}

SLUG=${AXLE_SLUG:-}; CERT_B64=${AXLE_CERT_B64:-}; CERT_URL=${AXLE_CERT_URL:-}; CERT_FILE=${AXLE_CERT_FILE:-}
THUMB_EXPECTED=${AXLE_THUMBPRINT:-}; REGION=${AXLE_REGION:-eastus2}; BILLING_SCOPE=${AXLE_BILLING_SCOPE:-}
BILLING_ACCOUNT=""; BILLING_PROFILE=""; INVOICE_SECTION=""
BUDGET_AMOUNT=${AXLE_BUDGET_AMOUNT:-}; BUDGET_EMAIL=${AXLE_BUDGET_EMAIL:-}; GITHUB_ORG=${AXLE_GITHUB_ORG:-}
CHECK=0; YES=0; LEGACY_CONSENT=0
case "${AXLE_LEGACY_TERRAFORM_CONSENT:-}" in
  1|true|TRUE|yes|YES) LEGACY_CONSENT=1 ;;
esac
PROP_TIMEOUT=${AXLE_PROPAGATION_TIMEOUT:-600}; PROP_SLEEP=${AXLE_PROPAGATION_SLEEP:-10}

while [ $# -gt 0 ]; do
  case "$1" in
    --slug) SLUG=$2; shift 2 ;;
    --cert-b64) CERT_B64=$2; shift 2 ;;
    --cert-url) CERT_URL=$2; shift 2 ;;
    --cert-file) CERT_FILE=$2; shift 2 ;;
    --thumbprint) THUMB_EXPECTED=$2; shift 2 ;;
    --region) REGION=$2; shift 2 ;;
    --billing-scope) BILLING_SCOPE=$2; shift 2 ;;
    --billing-account) BILLING_ACCOUNT=$2; shift 2 ;;
    --billing-profile) BILLING_PROFILE=$2; shift 2 ;;
    --invoice-section) INVOICE_SECTION=$2; shift 2 ;;
    --budget-amount) BUDGET_AMOUNT=$2; shift 2 ;;
    --budget-email) BUDGET_EMAIL=$2; shift 2 ;;
    --github-org) GITHUB_ORG=$2; shift 2 ;;
    --legacy-terraform-consent) LEGACY_CONSENT=1; shift ;;
    --check) CHECK=1; shift ;;
    --yes|-y) YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1 (--help lists the flags)" >&2; exit 2 ;;
  esac
done

bad() { echo "error: $*" >&2; exit 2; }
[[ "$SLUG" =~ ^[a-z][a-z0-9-]{1,30}$ ]] || bad "--slug is required: lower case letters, digits and dashes"
[[ "$REGION" =~ ^[a-z0-9]+$ ]] || bad "--region looks wrong: $REGION (example: eastus2)"
n=0; for v in "$CERT_B64" "$CERT_URL" "$CERT_FILE"; do [ -n "$v" ] && n=$((n + 1)); done
[ "$n" = 1 ] || bad "give exactly one of --cert-b64, --cert-url, --cert-file"
if [ -n "$BILLING_ACCOUNT$BILLING_PROFILE$INVOICE_SECTION" ]; then
  if [ -z "$BILLING_ACCOUNT" ] || [ -z "$BILLING_PROFILE" ] || [ -z "$INVOICE_SECTION" ]; then
    bad "--billing-account, --billing-profile and --invoice-section go together"
  fi
  [ -z "$BILLING_SCOPE" ] || bad "give --billing-scope or the three billing names, not both"
  BILLING_SCOPE="/providers/Microsoft.Billing/billingAccounts/$BILLING_ACCOUNT/billingProfiles/$BILLING_PROFILE/invoiceSections/$INVOICE_SECTION"
fi
if [ -n "$BILLING_SCOPE" ]; then
  [[ "$BILLING_SCOPE" =~ ^/providers/Microsoft\.Billing/billingAccounts/[^/]+/billingProfiles/[^/]+/invoiceSections/[^/]+$ ]] \
    || bad "--billing-scope must be /providers/Microsoft.Billing/billingAccounts/<a>/billingProfiles/<p>/invoiceSections/<i>"
fi
if [ -n "$BUDGET_AMOUNT" ]; then
  [[ "$BUDGET_AMOUNT" =~ ^[0-9]+$ ]] || bad "--budget-amount must be a whole number"
  [ -n "$BUDGET_EMAIL" ] || bad "--budget-email is required with --budget-amount"
fi
THUMB_EXPECTED=$(printf '%s' "$THUMB_EXPECTED" | tr -d ': ' | tr '[:lower:]' '[:upper:]')

SUB_NAME="$SLUG-axle"
APP_NAME="$SLUG-axle-terraform"
BUDGET_NAME="$SLUG-axle-monthly"

for t in az python3 openssl; do
  command -v "$t" >/dev/null || { echo "error: $t not found (run this in Azure Cloud Shell, Bash)" >&2; exit 1; }
done

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# --- helpers ---------------------------------------------------------------------------------------------------

# pj CODE: run python on the JSON from stdin, bound to d.
pj() { python3 -c 'import json, sys
d = json.load(sys.stdin)
'"$1"; }

# api METHOD URL [BODY_FILE]: az rest as the signed-in admin. JSON on stdout, error text in $WORK/err.
api() {
  local args=(rest --only-show-errors --method "$1" --url "$2" -o json)
  if [ -n "${3:-}" ]; then args+=(--body "@$3" --headers Content-Type=application/json); fi
  az "${args[@]}" 2>"$WORK/err"
}
not_found() { grep -qiE 'not ?found|\(404\)|404 client error' "$WORK/err"; }
# Errors that mean "not replicated yet" (a new app, service principal or role assignment); anything else stops.
transient() { [ ! -s "$WORK/err" ] || grep -qiE 'not ?found|does not exist|does not reference|principal|replicat|try again|too ?many ?requests|429|503|unavailable' "$WORK/err"; }
die() {
  echo "error: $*" >&2
  if [ -s "$WORK/err" ]; then sed 's/^/  az: /' "$WORK/err" | head -n 20 >&2; fi
  exit 1
}

CHANGES=0
ok()      { printf '  %-17s ok      %s\n' "$1" "$2"; }
did()     { printf '  %-17s done    %s\n' "$1" "$2"; }
pending() { printf '  %-17s %-7s %s\n' "$1" "$([ "$CHECK" = 1 ] && echo would || echo todo)" "$2"; CHANGES=1; }
warn()    { printf '  %-17s warning %s\n' "$1" "$2"; }

# retry DESC CMD...: run CMD until it succeeds; wait only while the failure looks like replication lag.
retry() {
  local desc=$1 start
  shift
  start=$(date +%s)
  : > "$WORK/err"
  until "$@"; do
    transient || die "$desc failed"
    if [ $(( $(date +%s) - start )) -ge "$PROP_TIMEOUT" ]; then die "$desc did not succeed within ${PROP_TIMEOUT}s"; fi
    echo "    ... $desc: waiting for Entra/Azure replication (retry in ${PROP_SLEEP}s)" >&2
    sleep "$PROP_SLEEP"
  done
}

# body PYTHON: write the JSON the python prints to a body file and print its path.
body() { python3 -c "$1" > "$WORK/body.json"; echo "$WORK/body.json"; }

# --- the certificate -------------------------------------------------------------------------------------------

if [ -n "$CERT_URL" ]; then
  curl -fsSL --max-time 60 "$CERT_URL" -o "$WORK/cert.in" || { echo "error: could not download $CERT_URL" >&2; exit 1; }
elif [ -n "$CERT_FILE" ]; then
  cp "$CERT_FILE" "$WORK/cert.in"
else
  printf '%s' "$CERT_B64" | tr -d ' \n' \
    | python3 -c 'import base64, sys; sys.stdout.buffer.write(base64.b64decode(sys.stdin.read(), validate=True))' \
    > "$WORK/cert.in" 2>/dev/null || { echo "error: --cert-b64 is not valid base64" >&2; exit 1; }
fi
if grep -q 'PRIVATE KEY' "$WORK/cert.in" 2>/dev/null; then
  echo "error: the certificate input contains a PRIVATE KEY. Stop, do not pass it on, and tell your operator." >&2
  exit 1
fi
if grep -q -- '-----BEGIN CERTIFICATE-----' "$WORK/cert.in" 2>/dev/null; then fmt=PEM; else fmt=DER; fi
openssl x509 -inform "$fmt" -in "$WORK/cert.in" -out "$WORK/cert.pem" 2>/dev/null \
  || { echo "error: the certificate input is not an X.509 certificate" >&2; exit 1; }
THUMB=$(openssl x509 -in "$WORK/cert.pem" -noout -fingerprint -sha1 | sed 's/.*=//; s/://g' | tr '[:lower:]' '[:upper:]')
CERT_SUBJECT=$(openssl x509 -in "$WORK/cert.pem" -noout -subject | sed 's/^subject= *//')
CERT_END=$(openssl x509 -in "$WORK/cert.pem" -noout -enddate | sed 's/^notAfter=//')
if [ -n "$THUMB_EXPECTED" ] && [ "$THUMB_EXPECTED" != "$THUMB" ]; then
  echo "error: certificate thumbprint $THUMB is not the expected $THUMB_EXPECTED. Ask your operator for a new paste." >&2
  exit 1
fi
openssl x509 -checkend 0 -noout -in "$WORK/cert.pem" >/dev/null || { echo "error: the certificate expired on $CERT_END" >&2; exit 1; }

# --- who is signed in ------------------------------------------------------------------------------------------

ACCOUNT=$(az account show -o json 2>"$WORK/err") || die "az is not signed in (open Cloud Shell from portal.azure.com)"
TENANT_ID=$(printf '%s' "$ACCOUNT" | pj 'print(d["tenantId"])')
SIGNED_IN=$(printf '%s' "$ACCOUNT" | pj 'u = d.get("user") or {}; print("%s (%s)" % (u.get("name", "?"), u.get("type", "?")))')

cat <<EOF
Axle customer bootstrap ($VERSION)  mode: $([ "$CHECK" = 1 ] && echo "check, read only" || echo apply)
  tenant          $TENANT_ID
  signed in as    $SIGNED_IN
  slug            $SLUG
  subscription    $SUB_NAME$([ -n "$BILLING_SCOPE" ] && echo "  (created under $BILLING_SCOPE if missing)")
  app             $APP_NAME  (single tenant, no client secret)
  certificate     $THUMB  $CERT_SUBJECT  valid until $CERT_END
  directory roles Application Administrator, Groups Administrator$([ "$LEGACY_CONSENT" = 1 ] && echo ", Privileged Role Administrator (legacy Terraform consent; only for entra_admin_consent_enabled = true)")
  Azure role      Owner on $SUB_NAME, except assigning Owner, User Access Administrator, RBAC Administrator
  budget          $([ -n "$BUDGET_AMOUNT" ] && echo "$BUDGET_NAME $BUDGET_AMOUNT per month, alerts to $BUDGET_EMAIL" || echo "none requested")
  region          $REGION$([ -n "$GITHUB_ORG" ] && printf '\n  GitHub org      %s' "$GITHUB_ORG")
EOF
if [ "$CHECK" = 0 ] && [ "$YES" = 0 ]; then
  if [ -t 0 ]; then
    printf 'Continue? [y/N] '
    read -r answer
    case "$answer" in y|Y|yes|YES) ;; *) echo "Nothing changed."; exit 0 ;; esac
  else
    echo "error: not a terminal; add --yes to run without the question" >&2; exit 2
  fi
fi
echo

# --- 1. subscription -------------------------------------------------------------------------------------------

SUB_ID=""
find_subscription() {
  local out
  out=$(api get "$ARM/subscriptions?api-version=2022-12-01") || die "could not list subscriptions"
  printf '%s' "$out" | SUB_NAME="$SUB_NAME" pj '
import os
name = os.environ["SUB_NAME"]
live = [s for s in d.get("value", []) if s.get("displayName") == name and s.get("state") == "Enabled"]
for s in d.get("value", []):
    if s.get("displayName") == name and s.get("state") != "Enabled":
        print("  (ignoring %s %s, state %s)" % (name, s["subscriptionId"], s.get("state")), file=sys.stderr)
if len(live) > 1:
    sys.exit("error: more than one Enabled subscription is named %s" % name)
print(live[0]["subscriptionId"] if live else "")'
}
alias_ready() {
  local out
  out=$(api get "$ARM/providers/Microsoft.Subscription/aliases/$SUB_NAME?api-version=2021-10-01") || return 1
  SUB_ID=$(printf '%s' "$out" | pj '
p = d.get("properties", {})
if p.get("provisioningState") == "Failed": sys.exit("error: subscription alias provisioning failed")
print((p.get("subscriptionId") or "") if p.get("provisioningState") == "Succeeded" else "")')
  [ -n "$SUB_ID" ]
}

SUB_ID=$(find_subscription)
if [ -n "$SUB_ID" ]; then
  ok subscription "$SUB_NAME $SUB_ID"
elif [ -n "$BILLING_SCOPE" ]; then
  if [ "$CHECK" = 1 ]; then
    pending subscription "create $SUB_NAME under the invoice section (subscription alias)"
  else
    b=$(SUB_NAME="$SUB_NAME" SCOPE="$BILLING_SCOPE" body 'import json, os
print(json.dumps({"properties": {"displayName": os.environ["SUB_NAME"], "workload": "Production",
                                 "billingScope": os.environ["SCOPE"]}}))')
    api put "$ARM/providers/Microsoft.Subscription/aliases/$SUB_NAME?api-version=2021-10-01" "$b" >/dev/null \
      || die "could not create the subscription. You need billing owner or contributor on the invoice section."
    retry "subscription $SUB_NAME" alias_ready
    did subscription "created $SUB_NAME $SUB_ID"
  fi
else
  pending subscription "no Enabled subscription named $SUB_NAME. Create it in the portal (Subscriptions > + Add), or get your billing ids into the paste, then run the same paste again."
fi

# --- 2. app registration and certificate -----------------------------------------------------------------------

APP_ID=""; APP_OBJ=""; SP_ID=""
out=$(api get "$GRAPH/applications?\$filter=displayName%20eq%20'$APP_NAME'&\$select=id,appId,signInAudience,passwordCredentials") \
  || die "could not read app registrations"
apps=$(printf '%s' "$out" | pj '
v = d.get("value", [])
a = v[0] if v else {}
print(len(v), a.get("id", "-"), a.get("appId", "-"), a.get("signInAudience", "-"), len(a.get("passwordCredentials") or []))')
read -r n APP_OBJ APP_ID audience secrets <<< "$apps"
[ "$n" -le 1 ] || die "$n app registrations are named $APP_NAME; delete the extra ones first"
if [ "$n" = 1 ]; then
  ok app "$APP_NAME appId $APP_ID"
  [ "$audience" = AzureADMyOrg ] || warn app "sign-in audience is $audience, expected AzureADMyOrg (single tenant)"
  [ "$secrets" = 0 ] || warn app "has $secrets client secret(s). Axle never uses one: delete them under Certificates & secrets."
else
  APP_OBJ=""; APP_ID=""
  if [ "$CHECK" = 1 ]; then
    pending app "create $APP_NAME (single tenant)"
  else
    b=$(APP_NAME="$APP_NAME" body 'import json, os
print(json.dumps({"displayName": os.environ["APP_NAME"], "signInAudience": "AzureADMyOrg",
                  "notes": "Axle installer identity. Certificate credential only; created by tools/customer/bootstrap.sh."}))')
    out=$(api post "$GRAPH/applications" "$b") || die "could not create the app registration"
    read -r APP_OBJ APP_ID <<< "$(printf '%s' "$out" | pj 'print(d["id"], d["appId"])')"
    did app "created $APP_NAME appId $APP_ID"
  fi
fi

cert_present() {
  local out
  out=$(api get "$GRAPH/applications/$APP_OBJ?\$select=keyCredentials") || return 1
  printf '%s' "$out" | THUMB="$THUMB" pj '
import os
t = os.environ["THUMB"]
sys.exit(0 if any((k.get("customKeyIdentifier") or "").upper() == t for k in d.get("keyCredentials") or []) else 1)'
}
if [ -z "$APP_OBJ" ]; then
  pending certificate "upload $THUMB to the new app"
elif cert_present; then
  ok certificate "$THUMB"
elif [ "$CHECK" = 1 ]; then
  pending certificate "upload $THUMB"
else
  # --append keeps the app's other credentials: a plain Graph PATCH would replace the whole keyCredentials list.
  az ad app credential reset --only-show-errors --id "$APP_OBJ" --cert "@$WORK/cert.pem" --append \
    --display-name "axle operator $(date -u +%Y-%m-%d)" >/dev/null 2>"$WORK/err" || die "could not upload the certificate"
  retry "certificate on $APP_NAME" cert_present
  did certificate "uploaded $THUMB"
fi

# --- 3. service principal --------------------------------------------------------------------------------------

find_sp() {
  local out
  out=$(api get "$GRAPH/servicePrincipals?\$filter=appId%20eq%20'$APP_ID'&\$select=id") || return 1
  SP_ID=$(printf '%s' "$out" | pj 'v = d.get("value", []); print(v[0]["id"] if v else "")')
}
create_sp() {
  local b out
  b=$(APP_ID="$APP_ID" body 'import json, os; print(json.dumps({"appId": os.environ["APP_ID"]}))')
  out=$(api post "$GRAPH/servicePrincipals" "$b") || return 1
  SP_ID=$(printf '%s' "$out" | pj 'print(d["id"])')
}
if [ -z "$APP_ID" ]; then
  pending service-principal "create for the new app"
else
  find_sp || die "could not read service principals"
  if [ -n "$SP_ID" ]; then
    ok service-principal "$SP_ID"
  elif [ "$CHECK" = 1 ]; then
    pending service-principal "create for $APP_ID"
  else
    retry "service principal for $APP_ID" create_sp
    did service-principal "created $SP_ID"
  fi
fi

# --- 4. Entra directory roles ----------------------------------------------------------------------------------

role_name() {
  case "$1" in
    "$ROLE_APP_ADMIN") echo "Application Administrator" ;;
    "$ROLE_GROUPS_ADMIN") echo "Groups Administrator" ;;
    "$ROLE_PRIV_ROLE_ADMIN") echo "Privileged Role Administrator" ;;
  esac
}
assign_role() {
  local b
  b=$(SP="$SP_ID" ROLE="$1" body 'import json, os
print(json.dumps({"@odata.type": "#microsoft.graph.unifiedRoleAssignment", "principalId": os.environ["SP"],
                  "roleDefinitionId": os.environ["ROLE"], "directoryScopeId": "/"}))')
  api post "$GRAPH/roleManagement/directory/roleAssignments" "$b" >/dev/null
}
want_roles="$ROLE_APP_ADMIN $ROLE_GROUPS_ADMIN"
if [ "$LEGACY_CONSENT" = 1 ]; then
  want_roles="$want_roles $ROLE_PRIV_ROLE_ADMIN"
  echo "  note              Privileged Role Administrator is granted only for entra_admin_consent_enabled = true (legacy Terraform consent)."
fi
if [ -z "$SP_ID" ]; then
  if [ "$LEGACY_CONSENT" = 1 ]; then
    pending directory-roles "assign Application Administrator, Groups Administrator and Privileged Role Administrator to the new service principal"
  else
    pending directory-roles "assign Application Administrator and Groups Administrator to the new service principal"
  fi
else
  out=$(api get "$GRAPH/roleManagement/directory/roleAssignments?\$filter=principalId%20eq%20'$SP_ID'") \
    || die "could not read directory role assignments"
  have=$(printf '%s' "$out" | pj 'print(" ".join(a.get("roleDefinitionId", "") for a in d.get("value", []) if a.get("directoryScopeId") == "/"))')
  for role in $want_roles; do
    name=$(role_name "$role")
    case " $have " in
      *" $role "*) ok directory-role "$name" ;;
      *)
        if [ "$CHECK" = 1 ]; then
          pending directory-role "assign $name"
        else
          retry "$name for the service principal" assign_role "$role"
          did directory-role "assigned $name"
        fi ;;
    esac
  done
  if [ "$LEGACY_CONSENT" != 1 ]; then
    case " $have " in
      *" $ROLE_PRIV_ROLE_ADMIN "*)
        warn directory-role "Privileged Role Administrator is already assigned. It can be removed after confirming this fleet does not use the legacy Terraform consent path (entra_admin_consent_enabled = true)."
        ;;
    esac
  fi
fi

# --- 5. resource providers, Owner, budget (need the subscription) ----------------------------------------------

# The portal's "Allow user to assign all roles except privileged administrator roles Owner, UAA, RBAC
# (Recommended)". terraform/azure assigns only data and resource roles, never one of these three.
OWNER_CONDITION="((!(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})) OR (@Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAllValues:GuidNotEquals {$RBAC_OWNER, $RBAC_UAA, $RBAC_RBAC_ADMIN})) AND ((!(ActionMatches{'Microsoft.Authorization/roleAssignments/delete'})) OR (@Resource[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAllValues:GuidNotEquals {$RBAC_OWNER, $RBAC_UAA, $RBAC_RBAC_ADMIN}))"

owner_assignment() {  # prints "<assignment name> <yes|no: has the condition>", or nothing
  local out
  out=$(api get "$ARM/subscriptions/$SUB_ID/providers/Microsoft.Authorization/roleAssignments?api-version=2022-04-01&\$filter=principalId%20eq%20'$SP_ID'") || return 1
  printf '%s' "$out" | SUB="/subscriptions/$SUB_ID" OWNER="$RBAC_OWNER" GUIDS="$RBAC_OWNER $RBAC_UAA $RBAC_RBAC_ADMIN" pj '
import os
sub, owner, guids = os.environ["SUB"].lower(), os.environ["OWNER"], os.environ["GUIDS"].split()
for a in d.get("value", []):
    p = a.get("properties", {})
    if p.get("scope", "").lower() == sub and p.get("roleDefinitionId", "").lower().endswith(owner):
        c = (p.get("condition") or "").lower()
        print(a["name"], "yes" if all(g in c for g in guids) else "no")
        break'
}
put_owner() {  # put_owner NAME: create the assignment, or add the condition to the existing one in place
  local b
  b=$(SUB="$SUB_ID" SP="$SP_ID" OWNER="$RBAC_OWNER" COND="$OWNER_CONDITION" body 'import json, os
e = os.environ
print(json.dumps({"properties": {
    "roleDefinitionId": "/subscriptions/%s/providers/Microsoft.Authorization/roleDefinitions/%s" % (e["SUB"], e["OWNER"]),
    "principalId": e["SP"], "principalType": "ServicePrincipal", "condition": e["COND"], "conditionVersion": "2.0",
    "description": "Axle installer (tools/customer/bootstrap.sh): Owner, except assigning Owner, UAA or RBAC Administrator"}}))')
  api put "$ARM/subscriptions/$SUB_ID/providers/Microsoft.Authorization/roleAssignments/$1?api-version=2022-04-01" "$b" >/dev/null
}
owner_visible() { local s; s=$(owner_assignment) || return 1; [ "${s#* }" = yes ]; }

if [ -z "$SUB_ID" ]; then
  pending providers "register after the subscription exists"
  pending owner "assign after the subscription exists"
  if [ -n "$BUDGET_AMOUNT" ]; then pending budget "create after the subscription exists"; fi
else
  # Resource providers.
  out=$(api get "$ARM/subscriptions/$SUB_ID/providers?api-version=2021-04-01") || die "could not list resource providers"
  missing=$(printf '%s' "$out" | WANT="$PROVIDERS" pj '
import os
state = {p["namespace"].lower(): p.get("registrationState") for p in d.get("value", [])}
print(" ".join(n for n in os.environ["WANT"].split() if state.get(n.lower()) not in ("Registered", "Registering")))')
  if [ -z "$missing" ]; then
    ok providers "all $(echo "$PROVIDERS" | wc -w | tr -d ' ') registered"
  elif [ "$CHECK" = 1 ]; then
    pending providers "register $missing"
  else
    for ns in $missing; do
      api post "$ARM/subscriptions/$SUB_ID/providers/$ns/register?api-version=2021-04-01" >/dev/null || die "could not register $ns"
    done
    did providers "registering $missing (finishes in the background)"
  fi

  # Owner, with the condition.
  if [ -z "$SP_ID" ]; then
    pending owner "assign Owner (with the condition) to the new service principal"
  else
    owner=$(owner_assignment) || die "could not read role assignments on $SUB_NAME"
    read -r owner_name owner_cond <<< "${owner:-- -}"
    if [ "$owner_cond" = yes ]; then
      ok owner "Owner on $SUB_NAME with the condition"
    elif [ "$CHECK" = 1 ]; then
      if [ "$owner_name" != - ]; then pending owner "add the condition to the existing Owner assignment (today it may assign Owner)"
      else pending owner "assign Owner on $SUB_NAME with the condition"; fi
    else
      name=$owner_name
      [ "$name" != - ] || name=$(python3 -c 'import uuid; print(uuid.uuid4())')
      retry "Owner for the service principal" put_owner "$name"
      retry "Owner assignment to replicate" owner_visible
      if [ "$owner_name" != - ]; then did owner "added the condition to Owner on $SUB_NAME"
      else did owner "assigned Owner on $SUB_NAME with the condition"; fi
    fi
  fi

  # Budget.
  if [ -n "$BUDGET_AMOUNT" ]; then
    burl="$ARM/subscriptions/$SUB_ID/providers/Microsoft.Consumption/budgets/$BUDGET_NAME?api-version=2023-05-01"
    if out=$(api get "$burl"); then exists=1
    elif not_found; then exists=0; out='{}'
    else die "could not read budget $BUDGET_NAME"; fi
    verdict=$(printf '%s' "$out" | AMOUNT="$BUDGET_AMOUNT" EMAILS="$BUDGET_EMAIL" pj '
import os
p = d.get("properties", {})
want = sorted({e.strip().lower() for e in os.environ["EMAILS"].split(",") if e.strip()})
have = sorted({e.lower() for n in (p.get("notifications") or {}).values() for e in n.get("contactEmails") or []})
print("same" if p and float(p.get("amount", -1)) == float(os.environ["AMOUNT"]) and have == want else
      "amount %s, alerts to %s" % (p.get("amount"), ",".join(have) or "nobody"))')
    if [ "$verdict" = same ]; then
      ok budget "$BUDGET_NAME $BUDGET_AMOUNT per month"
    elif [ "$CHECK" = 1 ]; then
      if [ "$exists" = 1 ]; then pending budget "update $BUDGET_NAME (now $verdict)"
      else pending budget "create $BUDGET_NAME $BUDGET_AMOUNT per month"; fi
    else
      printf '%s' "$out" | AMOUNT="$BUDGET_AMOUNT" EMAILS="$BUDGET_EMAIL" python3 -c 'import datetime, json, os, sys
old = json.load(sys.stdin)
emails = [e.strip() for e in os.environ["EMAILS"].split(",") if e.strip()]
period = old.get("properties", {}).get("timePeriod") or {"startDate": datetime.date.today().replace(day=1).isoformat() + "T00:00:00Z"}
def alert(threshold, kind):
    return {"enabled": True, "operator": "GreaterThanOrEqualTo", "threshold": threshold, "thresholdType": kind,
            "contactEmails": emails}
new = {"properties": {"category": "Cost", "amount": int(os.environ["AMOUNT"]), "timeGrain": "Monthly", "timePeriod": period,
       "notifications": {"actual_80": alert(80, "Actual"), "actual_100": alert(100, "Actual"),
                         "forecast_100": alert(100, "Forecasted")}}}
if old.get("eTag"): new["eTag"] = old["eTag"]
print(json.dumps(new))' > "$WORK/budget.json"
      api put "$burl" "$WORK/budget.json" >/dev/null || die "could not write budget $BUDGET_NAME"
      did budget "$([ "$exists" = 1 ] && echo updated || echo created) $BUDGET_NAME $BUDGET_AMOUNT per month (80% and 100% actual, 100% forecast)"
    fi
  fi
fi

# --- summary ---------------------------------------------------------------------------------------------------

echo
if [ "$CHECK" = 1 ]; then
  if [ "$CHANGES" = 0 ]; then echo "Check: nothing to change."
  else echo "Check: the lines marked 'would' are what the same paste without --check does."; fi
elif [ "$CHANGES" = 1 ]; then
  echo "Not finished: see the lines marked 'todo', then run the same paste again."
fi
SUMMARY=$(TENANT="$TENANT_ID" SUB="$SUB_ID" SUBN="$SUB_NAME" APP="$APP_ID" APPN="$APP_NAME" OBJ="$APP_OBJ" SP="$SP_ID" \
  THUMB="$THUMB" REGION="$REGION" SLUG="$SLUG" GH="$GITHUB_ORG" BUDGET="${BUDGET_AMOUNT:+$BUDGET_NAME}" V="$VERSION" \
  DONE="$([ "$CHANGES" = 0 ] && echo true || echo false)" python3 -c 'import json, os
e = os.environ
s = {"axleBootstrap": e["V"], "slug": e["SLUG"], "complete": e["DONE"] == "true", "tenantId": e["TENANT"],
     "subscriptionName": e["SUBN"], "subscriptionId": e["SUB"] or None, "appName": e["APPN"], "appId": e["APP"] or None,
     "appObjectId": e["OBJ"] or None, "servicePrincipalObjectId": e["SP"] or None, "certThumbprint": e["THUMB"],
     "region": e["REGION"], "budget": e["BUDGET"] or None, "githubOrg": e["GH"] or None}
print(json.dumps(s, separators=(",", ":")))')
echo "----- send this line to your operator (ids only, no secrets) -----"
echo "$SUMMARY"
echo "------------------------------------------------------------------"
[ "$CHANGES" = 0 ] || exit 3
