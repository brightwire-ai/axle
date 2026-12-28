#!/usr/bin/env bash
# Mention-responder client credentials: off by default, confidential client
# with the service account in hub-admins and audience mcp-axle. The client
# secret is written to a Kubernetes Secret and is not logged.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

render > "$work/default.yaml"
python3 - "$work/default.yaml" "$work/default-realms.json" <<'PY'
import sys, yaml
for doc in yaml.safe_load_all(open(sys.argv[1])):
    if doc and doc.get("kind") == "ConfigMap" and "realms.json" in doc.get("data", {}):
        open(sys.argv[2], "w").write(doc["data"]["realms.json"])
        break
else:
    raise SystemExit("bootstrap ConfigMap not found")
PY
assert_eq "$(jq -c '.hubRealm.responderClients' "$work/default-realms.json")" "[]" "responder clients default off"

render \
  --set 'keycloak.realmBootstrap.hubRealm.responderClients[0].clientId=axle-responder-claude-code' \
  --set 'keycloak.realmBootstrap.hubRealm.responderClients[0].secretName=keycloak-client-axle-responder-claude-code' \
  > "$work/enabled.yaml"
python3 - "$work/enabled.yaml" "$work" <<'PY'
import sys, yaml
for doc in yaml.safe_load_all(open(sys.argv[1])):
    if doc and doc.get("kind") == "ConfigMap" and "bootstrap.sh" in doc.get("data", {}):
        open(sys.argv[2] + "/bootstrap.sh", "w").write(doc["data"]["bootstrap.sh"])
        open(sys.argv[2] + "/realms.json", "w").write(doc["data"]["realms.json"])
        break
else:
    raise SystemExit("bootstrap ConfigMap not found")
PY
assert_eq "$(jq -c '.hubRealm.responderClients[0] | {clientId, secretName, group, audiences, serviceAccount, standardFlow, publicClient}' "$work/realms.json")" \
  '{"clientId":"axle-responder-claude-code","secretName":"keycloak-client-axle-responder-claude-code","group":"hub-admins","audiences":["mcp-axle"],"serviceAccount":true,"standardFlow":false,"publicClient":false}' \
  "enabled responder client"
# shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
grep -q 'ensure_responder_client "\$HUB"' "$work/bootstrap.sh" || fail "bootstrap does not converge responder clients"
if render --set 'keycloak.realmBootstrap.hubRealm.responderClients[0].clientId=NOT_A_CLIENT' >"$work/bad.yaml" 2>"$work/bad.err"; then
  fail "a bad responder client id was accepted"
fi

SECRET='generated-client-secret-value'
: > "$work/fns.sh"
for fn in ensure_group ensure_client ensure_responder_client; do
  sed -n "/^$fn() {\$/,/^}\$/p" "$work/bootstrap.sh" >> "$work/fns.sh"
  grep -q "^$fn() {\$" "$work/fns.sh" || fail "$fn not found in bootstrap.sh"
done

(
  set -euo pipefail
  WORK="$work/api"
  mkdir -p "$WORK"
  export TARGET_NAMESPACE=platform KC_PUBLIC_URL=https://auth.example.test
  # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
  log() { printf '%s\n' "$*" >> "$work/log"; }
  # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
  fail() { printf 'fail: %s\n' "$*" >&2; exit 1; }
  # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
  login() { :; }
  # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
  expect() { [[ "$1" =~ ^($2)$ ]] || fail "$3: HTTP $1"; }
  : > "$work/calls"
  : > "$work/log"
  printf '%s\n' '[]' > "$work/clients"
  printf '%s\n' '[]' > "$work/groups"
  # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
  api() {
    printf '%s %s\n' "$1" "$2" >> "$work/calls"
    local body="${3-}"
    case "$1 $2" in
      "GET /realms/hub/clients?clientId="*) cp "$work/clients" "$WORK/out"; echo 200 ;;
      "POST /realms/hub/clients")
        printf '%s\n' "$body" > "$work/client-post.json"
        printf '%s\n' '[{"id":"client-1","clientId":"axle-responder-claude-code"}]' > "$work/clients"
        echo 201 ;;
      "PUT /realms/hub/clients/client-1") echo 204 ;;
      "PUT /realms/hub/clients/client-1/default-client-scopes/"*) echo 204 ;;
      "DELETE /realms/hub/clients/client-1/default-client-scopes/"*) echo 204 ;;
      "PUT /realms/hub/clients/client-1/optional-client-scopes/"*) echo 204 ;;
      "GET /realms/hub/clients/client-1/client-secret")
        printf '%s\n' "{\"value\":\"$SECRET\"}" > "$WORK/out"
        echo 200 ;;
      "GET /realms/hub/clients/client-1/service-account-user")
        printf '%s\n' '{"id":"user-1","username":"service-account-axle-responder-claude-code"}' > "$WORK/out"
        echo 200 ;;
      "GET /realms/hub/groups?search="*) cp "$work/groups" "$WORK/out"; echo 200 ;;
      "POST /realms/hub/groups")
        printf '%s\n' '[{"id":"group-1","name":"hub-admins"}]' > "$work/groups"
        echo 201 ;;
      "PUT /realms/hub/users/user-1/groups/group-1") echo 204 ;;
      *) fail "unexpected $1 $2"; echo 500 ;;
    esac
  }
  # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
  kubectl() {
    if [ "$1" = "apply" ]; then
      cat > "$work/applied.json"
      return 0
    fi
    python3 - "$SECRET" "$work/created-secret" <<'PY'
import json, sys
secret, path = sys.argv[1], sys.argv[2]
open(path, "w").write(secret)
print(json.dumps({"apiVersion":"v1","kind":"Secret","metadata":{"name":"keycloak-client-axle-responder-claude-code"},"stringData":{"clientSecret":secret}}))
PY
  }
  # shellcheck disable=SC1091
  source "$work/fns.sh"
  spec=$(jq -c '.hubRealm.responderClients[0]' "$work/realms.json")
  ensure_responder_client hub "$spec" scope-groups scope-axle-mcp
)
grep -q 'POST /realms/hub/clients' "$work/calls" || fail "client was not created"
grep -q 'PUT /realms/hub/users/user-1/groups/group-1' "$work/calls" || fail "service account was not added to the group"
python3 - "$work/log" "$SECRET" "$work/applied.json" "$work/client-post.json" <<'PY'
import json, sys
log, secret, applied, posted = sys.argv[1:]
text = open(log).read()
if secret in text:
    raise SystemExit("client secret was logged")
if "clientSecret" in text:
    raise SystemExit("client secret field was logged")
doc = json.load(open(applied))
if doc["stringData"]["clientSecret"] != secret:
    raise SystemExit("applied secret does not match the Keycloak value")
if doc["metadata"]["name"] != "keycloak-client-axle-responder-claude-code":
    raise SystemExit("secret name")
client = json.load(open(posted))
if client.get("standardFlowEnabled") is not False:
    raise SystemExit("browser login must be off")
if client.get("serviceAccountsEnabled") is not True:
    raise SystemExit("service account must be on")
if client.get("publicClient") is not False:
    raise SystemExit("client must be confidential")
audiences = [m["config"]["included.client.audience"] for m in client.get("protocolMappers") or []]
if audiences != ["mcp-axle"]:
    raise SystemExit("audience must be mcp-axle")
print("secret written and not logged")
PY

grep -q 'responder client hub/axle-responder-claude-code service account in hub-admins' "$work/log" || fail "service-account group was not recorded: $(cat "$work/log")"
if grep -q "$SECRET" "$work/log"; then
  fail "client secret appeared in the bootstrap log"
fi

pass
