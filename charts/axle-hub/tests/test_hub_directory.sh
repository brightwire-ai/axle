#!/usr/bin/env bash
# AX0/P7 hub-admin directory client: off by default; when enabled, provisions a
# confidential client-credentials client granted ONLY realm-management view-users
# (never manage-users) and wires KEYCLOAK_DIRECTORY_* env vars into control-api.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

BASE_ARGS=(
  --set controlApi.enabled=true
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
  --set controlApi.db.host=10.0.0.5
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com
  --set gcp.projectId=example-project
  --set gcp.cluster.name=c
  --set gcp.cluster.location=l
  --set domain=example.test
  --set 'controlApi.tenants[0].slug=alpha'
  --set 'controlApi.tenants[0].profile=lite'
  --set 'controlApi.network.apiServerCidrs[0]=172.16.0.0/28'
)

render "${BASE_ARGS[@]}" > "$work/default.yaml"
python3 - "$work/default.yaml" "$work/default-realms.json" <<'PY'
import sys, yaml
found_cm = False
found_dep = False
for doc in yaml.safe_load_all(open(sys.argv[1])):
    if not doc:
        continue
    if doc.get("kind") == "ConfigMap" and "realms.json" in doc.get("data", {}):
        open(sys.argv[2], "w").write(doc["data"]["realms.json"])
        found_cm = True
    if doc.get("kind") == "Deployment" and doc.get("metadata", {}).get("name", "").endswith("control-api"):
        found_dep = True
        for c in doc["spec"]["template"]["spec"]["containers"]:
            names = {e["name"] for e in c.get("env", [])}
            assert "KEYCLOAK_DIRECTORY_CLIENT_ID" not in names, "KEYCLOAK_DIRECTORY_CLIENT_ID emitted when disabled"
            assert "KEYCLOAK_DIRECTORY_CLIENT_SECRET" not in names, "KEYCLOAK_DIRECTORY_CLIENT_SECRET emitted when disabled"
assert found_cm and found_dep, f"missing resources cm={found_cm} dep={found_dep}"
PY
assert_eq "$(jq -r '.hubRealm.directoryClient // "absent"' "$work/default-realms.json")" "absent" "directoryClient defaults absent"

render "${BASE_ARGS[@]}" \
  --set 'controlApi.hubDirectory.enabled=true' \
  --set 'controlApi.hubDirectory.entraAllowedTenantId=11111111-1111-4111-8111-111111111111' \
  > "$work/enabled.yaml"
python3 - "$work/enabled.yaml" "$work" <<'PY'
import sys, yaml
found_cm = False
found_dep = False
for doc in yaml.safe_load_all(open(sys.argv[1])):
    if not doc:
        continue
    if doc.get("kind") == "ConfigMap" and "bootstrap.sh" in doc.get("data", {}):
        open(sys.argv[2] + "/bootstrap.sh", "w").write(doc["data"]["bootstrap.sh"])
        open(sys.argv[2] + "/realms.json", "w").write(doc["data"]["realms.json"])
        found_cm = True
    if doc.get("kind") == "Deployment" and doc.get("metadata", {}).get("name", "").endswith("control-api"):
        found_dep = True
        env = {e["name"]: e for e in doc["spec"]["template"]["spec"]["containers"][0].get("env", [])}
        assert env["KEYCLOAK_DIRECTORY_CLIENT_ID"]["value"] == "control-api-directory", env
        assert env["KEYCLOAK_DIRECTORY_CLIENT_SECRET"]["valueFrom"]["secretKeyRef"]["name"] == "keycloak-client-control-api-directory"
        assert env["KEYCLOAK_DIRECTORY_CLIENT_SECRET"]["valueFrom"]["secretKeyRef"]["key"] == "clientSecret"
        assert env["KEYCLOAK_HUB_REALM"]["value"] == "hub"
        assert env["KEYCLOAK_HUB_ADMINS_GROUP"]["value"] == "hub-admins"
        assert env["ENTRA_ALLOWED_TENANT_ID"]["value"] == "11111111-1111-4111-8111-111111111111"
assert found_cm and found_dep, f"missing resources cm={found_cm} dep={found_dep}"
PY

assert_eq "$(jq -c '.hubRealm.directoryClient | {clientId, secretName, serviceAccount, standardFlow, publicClient}' "$work/realms.json")" \
  '{"clientId":"control-api-directory","secretName":"keycloak-client-control-api-directory","serviceAccount":true,"standardFlow":false,"publicClient":false}' \
  "enabled directory client spec"
# shellcheck disable=SC2016  # dollar is literal inside bootstrap.sh
grep -q 'ensure_directory_client "\$HUB"' "$work/bootstrap.sh" || fail "bootstrap does not invoke ensure_directory_client"

# Fleet-declared Mattermost bindings render as KEYCLOAK_DIRECTORY_MATTERMOST_BINDINGS JSON (absent when empty).
MM_USER_ID=$(printf 'mmroot%020d' 1)
render "${BASE_ARGS[@]}" \
  --set 'controlApi.hubDirectory.enabled=true' \
  --set 'controlApi.hubDirectory.mattermostBindings[0].subject=29f907e7-c955-4828-a986-e625c4258eb0' \
  --set "controlApi.hubDirectory.mattermostBindings[0].mattermostUserId=$MM_USER_ID" \
  > "$work/bindings.yaml"
python3 - "$work/bindings.yaml" "$work/enabled.yaml" <<'PY'
import json, sys, yaml
def env_of(path):
    for doc in yaml.safe_load_all(open(path)):
        if doc and doc.get("kind") == "Deployment" and doc["metadata"]["name"].endswith("control-api"):
            return {e["name"]: e for e in doc["spec"]["template"]["spec"]["containers"][0].get("env", [])}
    raise SystemExit("control-api Deployment missing")
env = env_of(sys.argv[1])
got = json.loads(env["KEYCLOAK_DIRECTORY_MATTERMOST_BINDINGS"]["value"])
assert got == [{"subject": "29f907e7-c955-4828-a986-e625c4258eb0", "mattermostUserId": "mmroot" + "0" * 19 + "1"}], got
assert "KEYCLOAK_DIRECTORY_MATTERMOST_BINDINGS" not in env_of(sys.argv[2]), "bindings env emitted when empty"
PY
if render --set 'controlApi.hubDirectory.enabled=true' --set 'controlApi.hubDirectory.mattermostBindings[0].subject=kc-admin' --set 'controlApi.hubDirectory.mattermostBindings[0].mattermostUserId=casey' >"$work/badmm.yaml" 2>"$work/badmm.err"; then
  fail "invalid mattermostUserId was accepted"
fi

if render --set 'controlApi.hubDirectory.enabled=true' --set 'controlApi.hubDirectory.entraAllowedTenantId=not-a-guid' >"$work/bad.yaml" 2>"$work/bad.err"; then
  fail "invalid entraAllowedTenantId was accepted"
fi

# Prove ensure_directory_client strips any extra realm-management role (e.g. manage-users),
# grants ONLY view-users, and attaches kc-admin-api as a default scope when Keycloak 26.8+
# exposes it (while remaining a no-op on Keycloak 26.7 when absent). Also prove
# ensure_mfa_reset_client attaches kc-admin-api when present.
: > "$work/fns.sh"
for fn in ensure_client ensure_admin_api_scope ensure_directory_client ensure_mfa_reset_client; do
  sed -n "/^$fn() {\$/,/^}\$/p" "$work/bootstrap.sh" >> "$work/fns.sh"
  grep -q "^$fn() {\$" "$work/fns.sh" || fail "$fn not found in bootstrap.sh"
done

run_stub_dir() {
  local scopes_json=$1
  (
    set -euo pipefail
    WORK="$work/api"
    mkdir -p "$WORK"
    export TARGET_NAMESPACE=platform KC_PUBLIC_URL=https://auth.example.test
    # shellcheck disable=SC2329  # mock invoked by sourced function
    log() { printf '%s\n' "$*" >> "$work/log"; }
    # shellcheck disable=SC2329  # mock invoked by sourced function
    fail() { printf 'fail: %s\n' "$*" >&2; exit 1; }
    # shellcheck disable=SC2329  # mock invoked by sourced function
    login() { :; }
    # shellcheck disable=SC2329  # mock invoked by sourced function
    expect() { [[ "$1" =~ ^($2)$ ]] || fail "$3: HTTP $1"; }
    : > "$work/calls"
    : > "$work/log"
    # shellcheck disable=SC2329  # mock invoked by sourced function
    kubectl() {
      if [ "${1:-}" = create ]; then
        printf '{"apiVersion":"v1","kind":"Secret","metadata":{"name":"keycloak-client-stub"}}\n'
      fi
    }
    # shellcheck disable=SC2329  # mock invoked by sourced function
    api() {
      local method=$1 path=$2 body=${3:-}
      printf '%s %s %s\n' "$method" "$path" "$body" >> "$work/calls"
      case "$method $path" in
        "GET /realms/hub/client-scopes")
          printf '%s\n' "$scopes_json" > "$WORK/out"
          echo 200 ;;
        "GET /realms/hub/clients?clientId=control-api-directory")
          printf '%s\n' '[{"id":"cid-dir","clientId":"control-api-directory"}]' > "$WORK/out"
          echo 200 ;;
        "GET /realms/hub/clients?clientId=control-api-mfa")
          printf '%s\n' '[{"id":"cid-mfa","clientId":"control-api-mfa"}]' > "$WORK/out"
          echo 200 ;;
        "GET /realms/hub/clients?clientId=realm-management")
          printf '%s\n' '[{"id":"cid-rm","clientId":"realm-management"}]' > "$WORK/out"
          echo 200 ;;
        "PUT /realms/hub/clients/cid-dir"|"PUT /realms/hub/clients/cid-dir/default-client-scopes/scope-1"|"PUT /realms/hub/clients/cid-dir/default-client-scopes/scope-kc-admin"|"DELETE /realms/hub/clients/cid-dir/default-client-scopes/scope-2"|"PUT /realms/hub/clients/cid-dir/optional-client-scopes/scope-2")
          echo 204 ;;
        "PUT /realms/hub/clients/cid-mfa"|"PUT /realms/hub/clients/cid-mfa/default-client-scopes/scope-1"|"PUT /realms/hub/clients/cid-mfa/default-client-scopes/scope-kc-admin"|"DELETE /realms/hub/clients/cid-mfa/default-client-scopes/scope-2"|"PUT /realms/hub/clients/cid-mfa/optional-client-scopes/scope-2")
          echo 204 ;;
        "GET /realms/hub/clients/cid-dir/client-secret"|"GET /realms/hub/clients/cid-mfa/client-secret")
          printf '%s\n' '{"value":"stub-dir-val"}' > "$WORK/out"
          echo 200 ;;
        "GET /realms/hub/clients/cid-dir/service-account-user")
          printf '%s\n' '{"id":"sa-uid-1"}' > "$WORK/out"
          echo 200 ;;
        "GET /realms/hub/clients/cid-mfa/service-account-user")
          printf '%s\n' '{"id":"sa-uid-mfa"}' > "$WORK/out"
          echo 200 ;;
        "GET /realms/hub/clients/cid-rm/roles/view-users")
          printf '%s\n' '{"id":"role-vu","name":"view-users"}' > "$WORK/out"
          echo 200 ;;
        "GET /realms/hub/clients/cid-rm/roles/manage-users")
          printf '%s\n' '{"id":"role-mu","name":"manage-users"}' > "$WORK/out"
          echo 200 ;;
        "GET /realms/hub/users/sa-uid-1/role-mappings/clients/cid-rm")
          # Pretend a previous misconfiguration granted manage-users; ensure_directory_client must strip it.
          printf '%s\n' '[{"id":"role-mu","name":"manage-users"},{"id":"role-vu","name":"view-users"}]' > "$WORK/out"
          echo 200 ;;
        "DELETE /realms/hub/users/sa-uid-1/role-mappings/clients/cid-rm"|"POST /realms/hub/users/sa-uid-1/role-mappings/clients/cid-rm"|"POST /realms/hub/users/sa-uid-mfa/role-mappings/clients/cid-rm")
          echo 204 ;;
        *)
          fail "unexpected API call: $method $path" ;;
      esac
    }
    # shellcheck disable=SC1091  # generated in temp work dir
    source "$work/fns.sh"
    spec=$(jq -c '.hubRealm.directoryClient' "$work/realms.json")
    ensure_directory_client hub "$spec" scope-1 scope-2
    ensure_mfa_reset_client hub scope-1 scope-2
  )
}

# Keycloak 26.7 (no kc-admin-api scope): both clients converge without attaching it.
run_stub_dir '[{"id":"scope-1","name":"groups"}]'
grep -q 'DELETE /realms/hub/users/sa-uid-1/role-mappings/clients/cid-rm \[{"id":"role-mu","name":"manage-users"}\]' "$work/calls" \
  || fail "extra manage-users role was not stripped: $(cat "$work/calls")"
grep -q 'POST /realms/hub/users/sa-uid-1/role-mappings/clients/cid-rm \[{"id":"role-vu","name":"view-users"}\]' "$work/calls" \
  || fail "view-users role was not granted: $(cat "$work/calls")"
! grep -q 'scope-kc-admin' "$work/calls" || fail "kc-admin-api attached when absent"
grep -q 'directory client hub/control-api-directory granted realm-management view-users only' "$work/log" \
  || fail "missing completion log: $(cat "$work/log")"

# Keycloak 26.8.2+ (CVE-2026-19688): both Admin REST clients get kc-admin-api default scope.
run_stub_dir '[{"id":"scope-1","name":"groups"},{"id":"scope-kc-admin","name":"kc-admin-api"}]'
grep -q 'PUT /realms/hub/clients/cid-dir/default-client-scopes/scope-kc-admin' "$work/calls" \
  || fail "control-api-directory missing kc-admin-api default scope: $(cat "$work/calls")"
grep -q 'PUT /realms/hub/clients/cid-mfa/default-client-scopes/scope-kc-admin' "$work/calls" \
  || fail "control-api-mfa missing kc-admin-api default scope: $(cat "$work/calls")"

# HTTP 409 handling for ensure_admin_api_scope: succeed only if kc-admin-api is actually attached.
run_stub_409() {
  local attached_json=$1
  (
    set -euo pipefail
    WORK="$work/api409"
    mkdir -p "$WORK"
    # shellcheck disable=SC2329  # mock invoked by sourced function
    log() { printf '%s\n' "$*" >> "$work/log409"; }
    # shellcheck disable=SC2329  # mock invoked by sourced function
    fail() { printf 'fail: %s\n' "$*" >&2; exit 1; }
    # shellcheck disable=SC2329  # mock invoked by sourced function
    expect() { [[ "$1" =~ ^($2)$ ]] || fail "$3: HTTP $1"; }
    # shellcheck disable=SC2329  # mock invoked by sourced function
    api() {
      case "$1 $2" in
        "GET /realms/hub/client-scopes")
          printf '%s\n' '[{"id":"scope-kc-admin","name":"kc-admin-api"}]' > "$WORK/out"
          echo 200 ;;
        "PUT /realms/hub/clients/cid-dir/default-client-scopes/scope-kc-admin")
          echo 409 ;;
        "GET /realms/hub/clients/cid-dir/default-client-scopes")
          printf '%s\n' "$attached_json" > "$WORK/out"
          echo 200 ;;
        *)
          fail "unexpected API call: $1 $2" ;;
      esac
    }
    # shellcheck disable=SC1091  # generated in temp work dir
    source "$work/fns.sh"
    ensure_admin_api_scope hub cid-dir
  )
}
run_stub_409 '[{"id":"scope-kc-admin","name":"kc-admin-api"}]' \
  || fail "ensure_admin_api_scope failed on 409 when kc-admin-api was already attached"
if run_stub_409 '[{"id":"scope-1","name":"groups"}]' 2>"$work/err409"; then
  fail "ensure_admin_api_scope must fail closed on 409 when kc-admin-api is not attached"
fi
grep -q 'HTTP 409 and scope is not attached' "$work/err409" \
  || fail "unexpected 409 failure message: $(cat "$work/err409")"

echo "PASS: test_hub_directory.sh"
