#!/usr/bin/env bash
# Hub realm sign-in from the rendered realm-bootstrap script, run against a stub admin API:
# ensure_flow (create, then re-converge requirements and authenticator config), ensure_idp with
# firstBrokerLogin / postBrokerLogin, ensure_browser_flow (password, sso-only, fail closed) and
# enforce_declared_users (exclusiveUsers). Plus the hub main section calling them in order.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
render \
  --set 'keycloak.realmBootstrap.hubRealm.users[0].username=casey' \
  --set 'keycloak.realmBootstrap.hubRealm.users[0].email=casey@example.test' \
  --set 'keycloak.realmBootstrap.hubRealm.identityProviders[0].providerId=google' \
  --set 'keycloak.realmBootstrap.hubRealm.identityProviders[0].hostedDomain=example.test' \
  --set 'keycloak.realmBootstrap.hubRealm.identityProviders[0].firstBrokerLogin=existing-users-only' \
  --set 'keycloak.realmBootstrap.hubRealm.identityProviders[0].postBrokerLogin=otp' \
  --set 'keycloak.realmBootstrap.hubRealm.browserLogin.mode=sso-only' \
  --set 'keycloak.realmBootstrap.hubRealm.browserLogin.identityProvider=google' \
  --set 'keycloak.realmBootstrap.hubRealm.exclusiveUsers=true' > "$work/render.yaml"
python3 - "$work/render.yaml" "$work" <<'PY'
import sys, yaml, json
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "ConfigMap" and "bootstrap.sh" in d.get("data", {}):
        open(sys.argv[2] + "/bootstrap.sh", "w").write(d["data"]["bootstrap.sh"])
        open(sys.argv[2] + "/realms.json", "w").write(d["data"]["realms.json"])
PY
# realms.json carries the hub sign-in desired state; tenant entries are unchanged in shape.
assert_eq "$(jq -c '.hubRealm.identityProviders' "$work/realms.json")" \
  '[{"alias":"google","enabled":true,"firstBrokerLogin":"existing-users-only","hostedDomain":"example.test","postBrokerLogin":"otp","providerId":"google","trustEmail":true}]' \
  "hub identity provider in realms.json"
assert_eq "$(jq -c '.hubRealm.browserLogin, .hubRealm.exclusiveUsers' "$work/realms.json" | paste -sd' ')" \
  '{"identityProvider":"google","mode":"sso-only"} true' "browserLogin and exclusiveUsers in realms.json"
# The hub section converges providers after users, then the browser flow, then the user lockout.
main=$(sed -n '/^HUB=/,$p' "$work/bootstrap.sh")
# shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
assert_eq "$(grep -oE 'ensure_user "\$HUB"|ensure_idp "\$HUB"|ensure_browser_flow "\$HUB"|enforce_declared_users "\$HUB"' <<<"$main" | paste -sd' ')" \
  'ensure_user "$HUB" ensure_idp "$HUB" ensure_browser_flow "$HUB" enforce_declared_users "$HUB"' "hub section order"
grep -q 'exclusiveUsers // false' <<<"$main" || fail "enforce_declared_users is gated on exclusiveUsers"
# A hub without providers (chart defaults) renders password mode and no lockout.
render > "$work/default.yaml"
python3 - "$work/default.yaml" <<'PY' || fail "default hub sign-in"
import sys, yaml, json
cm = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "ConfigMap" and "realms.json" in d.get("data", {})][0]
h = json.loads(cm["data"]["realms.json"])["hubRealm"]
assert h["identityProviders"] == [] and h["browserLogin"] == {"mode": "password", "identityProvider": ""} and h["exclusiveUsers"] is False, h
PY
# sso-only must name an enabled hub provider; the guard holds without the schema too.
for skip in "" --skip-schema-validation; do
  for bad in "" "--set keycloak.realmBootstrap.hubRealm.identityProviders[0].providerId=google --set keycloak.realmBootstrap.hubRealm.identityProviders[0].enabled=false"; do
    # shellcheck disable=SC2086
    err=$(render $skip $bad --set keycloak.realmBootstrap.hubRealm.browserLogin.mode=sso-only \
      --set keycloak.realmBootstrap.hubRealm.browserLogin.identityProvider=google 2>&1 >/dev/null) && fail "sso-only without an enabled provider must fail ($skip/$bad)"
    grep -q 'browserLogin' <<<"$err" || fail "the sso-only error names browserLogin"
  done
done
err=$(render --skip-schema-validation --set keycloak.realmBootstrap.hubRealm.identityProviders[0].providerId=google \
  --set keycloak.realmBootstrap.hubRealm.identityProviders[0].firstBrokerLogin=link 2>&1 >/dev/null) && fail "an unknown firstBrokerLogin must fail"
grep -q 'firstBrokerLogin' <<<"$err" || fail "the firstBrokerLogin error names the key"

for fn in ensure_flow converge_executions ensure_idp ensure_browser_flow enforce_declared_users lock_email ensure_upn_email_mapper; do
  sed -n "/^$fn() {\$/,/^}\$/p" "$work/bootstrap.sh" >> "$work/fns.sh"
  grep -q "^$fn() {\$" "$work/fns.sh" || fail "$fn not found in bootstrap.sh"
done

# Stub admin API for realm hub. Flows and their executions live in $work/state (created by POST, read
# by GET, requirement/config updated by PUT), so a second run sees what the first created. The
# identity provider answers $STUB_IDP (404 without it), GET /realms/hub answers {"browserFlow":
# $STUB_BROWSER}, GET users answers $STUB_USERS. Request log "$work/calls", bodies "$work/body.N".
reset_stub() { : > "$work/calls"; rm -rf "$work"/body* "$work/state"; mkdir -p "$work/state"; echo '[]' > "$work/state/flows"; }
run_fn() {
  (
    WORK="$work/api"; mkdir -p "$WORK"
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    log() { printf '%s\n' "$*" >> "$work/log"; }
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    fail() { echo "$1: $*" >&2; exit 1; }
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    login() { :; }
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    expect() { [[ "$1" =~ ^($2)$ ]] || fail "$3: HTTP $1"; }
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    api() {
      printf '%s %s\n' "$1" "$2" >> "$work/calls"
      local n m=$1 p=$2 body=${3:-} alias id
      n=$(wc -l < "$work/calls")
      [ -z "$body" ] || printf '%s' "$body" > "$work/body.$n"
      case "$m $p" in
        "GET /realms/hub/authentication/flows") cp "$work/state/flows" "$WORK/out"; echo 200 ;;
        "POST /realms/hub/authentication/flows")
          jq -c --arg id "f$n" --argjson b "$body" '. + [{id:$id, alias:$b.alias, builtIn:false}]' "$work/state/flows" > "$work/state/flows.new" && mv "$work/state/flows.new" "$work/state/flows"
          echo '[]' > "$work/state/execs.$(jq -r .alias <<<"$body")"; echo 201 ;;
        "GET /realms/hub/authentication/flows/"*/executions)
          alias=${p#/realms/hub/authentication/flows/}; alias=${alias%/executions}
          [ -f "$work/state/execs.$alias" ] || { echo 404; return; }
          cp "$work/state/execs.$alias" "$WORK/out"; echo 200 ;;
        "POST /realms/hub/authentication/flows/"*/executions/execution)
          alias=${p#/realms/hub/authentication/flows/}; alias=${alias%/executions/execution}
          jq -c --arg id "e$n" --argjson b "$body" '. + [{id:$id, providerId:$b.provider, requirement:"DISABLED", priority:0}]' "$work/state/execs.$alias" > "$work/state/x" && mv "$work/state/x" "$work/state/execs.$alias"
          echo 201 ;;
        "PUT /realms/hub/authentication/flows/"*/executions)
          alias=${p#/realms/hub/authentication/flows/}; alias=${alias%/executions}
          jq -c --argjson b "$body" 'map(if .id == $b.id then . + {requirement:$b.requirement, priority:$b.priority} else . end)' "$work/state/execs.$alias" > "$work/state/x" && mv "$work/state/x" "$work/state/execs.$alias"
          echo 204 ;;
        "POST /realms/hub/authentication/executions/"*/config)
          id=${p#/realms/hub/authentication/executions/}; id=${id%/config}
          for f in "$work"/state/execs.*; do
            jq -c --arg id "$id" --arg c "c$n" 'map(if .id == $id then . + {authenticationConfig:$c} else . end)' "$f" > "$work/state/x" && mv "$work/state/x" "$f"
          done
          echo 201 ;;
        "PUT /realms/hub/authentication/config/"*) echo 204 ;;
        "GET /realms/hub/identity-provider/instances/google")
          if [ -n "${STUB_IDP:-}" ]; then printf '%s' "$STUB_IDP" > "$WORK/out"; echo 200; else echo 404; fi ;;
        "POST /realms/hub/identity-provider/instances") echo 201 ;;
        "PUT /realms/hub/identity-provider/instances/"*) echo 204 ;;
        "GET /realms/hub") printf '{"realm":"hub","browserFlow":"%s"}' "${STUB_BROWSER:-browser}" > "$WORK/out"; echo 200 ;;
        "PUT /realms/hub") echo 204 ;;
        "GET /realms/hub/users?max=1000") printf '%s' "${STUB_USERS:-[]}" > "$WORK/out"; echo 200 ;;
        "PUT /realms/hub/users/"*) echo 204 ;;
        *) echo "stub: unexpected $m $p" >&2; echo 500 ;;
      esac
    }
    # shellcheck disable=SC1091
    source "$work/fns.sh"
    "$@"
  )
}
# body_of "METHOD PATH" JQ: the body of the last such call. calls_of PREFIX: the matching calls.
body_of() {
  local n; n=$(grep -n -x -F "$1" "$work/calls" | tail -1 | cut -d: -f1)
  [ -n "$n" ] || fail "no call $1"
  jq -r "$2" "$work/body.$n"
}
execs() { jq -r "$2" "$work/state/execs.$1"; }
F=/realms/hub/authentication/flows

# ensure_flow: creates the flow and its executions, sets requirement and priority, configures the
# redirector; a second run creates nothing and re-applies the settings through the existing config id.
reset_stub
SPEC='{"alias":"browser-sso-only","description":"d","executions":[{"provider":"auth-cookie","requirement":"ALTERNATIVE"},{"provider":"identity-provider-redirector","requirement":"ALTERNATIVE","config":{"defaultProvider":"google"}}]}'
id=$(run_fn ensure_flow hub "$SPEC" 2>"$work/err") || fail "ensure_flow create: $(cat "$work/err")"
assert_eq "$id" "$(jq -r '.[0].id' "$work/state/flows")" "ensure_flow prints the flow id"
assert_eq "$(body_of "POST $F" '[.alias, .providerId, .topLevel, .builtIn] | join(" ")')" "browser-sso-only basic-flow true false" "flow representation"
assert_eq "$(execs browser-sso-only '.[] | "\(.providerId):\(.requirement):\(.priority):\(.authenticationConfig != null)"' | paste -sd' ')" \
  "auth-cookie:ALTERNATIVE:10:false identity-provider-redirector:ALTERNATIVE:20:true" "executions converged in order, redirector configured"
redirector=$(execs browser-sso-only '.[] | select(.providerId == "identity-provider-redirector") | .id')
cfg=$(execs browser-sso-only '.[] | select(.providerId == "identity-provider-redirector") | .authenticationConfig')
assert_eq "$(body_of "POST /realms/hub/authentication/executions/$redirector/config" '[.alias, .config.defaultProvider] | join(" ")')" \
  "browser-sso-only-identity-provider-redirector google" "redirector config body"
cp "$work/calls" "$work/calls.first"
: > "$work/calls"
id=$(run_fn ensure_flow hub "$SPEC" 2>"$work/err") || fail "ensure_flow rerun: $(cat "$work/err")"
assert_eq "$id" "$(jq -r '.[0].id' "$work/state/flows")" "rerun finds the same flow"
assert_eq "$(grep -c '^POST' "$work/calls")" 0 "rerun creates nothing"
assert_eq "$(grep -c "^PUT $F/browser-sso-only/executions\$" "$work/calls")" 2 "rerun re-applies both requirements"
assert_eq "$(grep -c "^PUT /realms/hub/authentication/config/$cfg\$" "$work/calls")" 1 "rerun updates the existing config by id"
assert_eq "$(body_of "PUT /realms/hub/authentication/config/$cfg" '[.id, .config.defaultProvider] | join(" ")')" "$cfg google" "config update carries its id"

# ensure_idp: firstBrokerLogin existing-users-only and postBrokerLogin otp converge their flows and
# bind them on the provider; the defaults touch no flow and keep Keycloak's aliases.
export GOOGLE_IDP_CLIENT_ID=cid GOOGLE_IDP_CLIENT_SECRET=csec
reset_stub
run_fn ensure_idp hub '{"alias":"google","providerId":"google","enabled":true,"trustEmail":true,"hostedDomain":"example.test","firstBrokerLogin":"existing-users-only","postBrokerLogin":"otp"}' 2>"$work/err" \
  || fail "ensure_idp with broker flows: $(cat "$work/err")"
assert_eq "$(jq -r '.[].alias' "$work/state/flows" | paste -sd' ')" "broker-existing-users-only broker-otp" "both broker flows created"
assert_eq "$(execs broker-existing-users-only '.[] | "\(.providerId):\(.requirement)"' | paste -sd' ')" \
  "idp-detect-existing-broker-user:REQUIRED idp-auto-link:REQUIRED" "existing-users-only: detect existing, then auto link"
assert_eq "$(execs broker-otp '.[] | "\(.providerId):\(.requirement)"')" "auth-otp-form:REQUIRED" "otp: a required OTP form"
assert_eq "$(body_of "POST /realms/hub/identity-provider/instances" '[.firstBrokerLoginFlowAlias, .postBrokerLoginFlowAlias, .config.hostedDomain, .config.clientId] | join(" ")')" \
  "broker-existing-users-only broker-otp example.test cid" "provider bound to both flows"
reset_stub
run_fn ensure_idp hub '{"alias":"google","providerId":"google"}' 2>"$work/err" || fail "ensure_idp defaults: $(cat "$work/err")"
assert_eq "$(cat "$work/calls")" "GET /realms/hub/identity-provider/instances/google
POST /realms/hub/identity-provider/instances" "defaults touch no flow"
assert_eq "$(body_of "POST /realms/hub/identity-provider/instances" '[.firstBrokerLoginFlowAlias, .postBrokerLoginFlowAlias] | join("|")')" \
  "first broker login|" "defaults: Keycloak's first broker login, no post broker flow"
# An existing provider keeps the server's fields and takes the flow aliases (update path).
reset_stub
STUB_IDP='{"alias":"google","providerId":"google","internalId":"x1","enabled":true,"firstBrokerLoginFlowAlias":"first broker login","config":{"clientId":"old"}}' \
  run_fn ensure_idp hub '{"alias":"google","providerId":"google","firstBrokerLogin":"existing-users-only"}' 2>"$work/err" || fail "ensure_idp update: $(cat "$work/err")"
assert_eq "$(body_of "PUT /realms/hub/identity-provider/instances/google" '[.internalId, .firstBrokerLoginFlowAlias, .postBrokerLoginFlowAlias, .config.clientId] | join("|")')" \
  "x1|broker-existing-users-only||cid" "update binds the flow and keeps internalId"
reset_stub
if run_fn ensure_idp hub '{"providerId":"google","postBrokerLogin":"password"}' 2>/dev/null; then fail "an unknown postBrokerLogin must fail"; fi
[ ! -s "$work/calls" ] || fail "nothing reaches the API for an unknown postBrokerLogin"
unset GOOGLE_IDP_CLIENT_ID GOOGLE_IDP_CLIENT_SECRET

# ensure_browser_flow: password binds Keycloak's browser flow (only when it differs); sso-only needs an
# enabled provider, converges browser-sso-only and binds it; a missing or disabled provider changes nothing.
reset_stub
STUB_BROWSER=browser run_fn ensure_browser_flow hub '{"mode":"password","identityProvider":""}' 2>"$work/err" || fail "password mode: $(cat "$work/err")"
assert_eq "$(cat "$work/calls")" "GET /realms/hub" "password mode on the default flow writes nothing"
reset_stub
STUB_BROWSER=browser-sso-only run_fn ensure_browser_flow hub '{"mode":"password"}' 2>"$work/err" || fail "password mode back: $(cat "$work/err")"
assert_eq "$(body_of "PUT /realms/hub" '.browserFlow')" "browser" "password mode restores the built-in browser flow"
reset_stub
STUB_IDP='{"alias":"google","enabled":true}' run_fn ensure_browser_flow hub '{"mode":"sso-only","identityProvider":"google"}' 2>"$work/err" \
  || fail "sso-only: $(cat "$work/err")"
assert_eq "$(head -1 "$work/calls")" "GET /realms/hub/identity-provider/instances/google" "sso-only checks the provider first"
assert_eq "$(execs browser-sso-only '.[] | "\(.providerId):\(.requirement)"' | paste -sd' ')" \
  "auth-cookie:ALTERNATIVE identity-provider-redirector:ALTERNATIVE" "browser-sso-only: cookie, then redirector"
redirector=$(execs browser-sso-only '.[] | select(.providerId == "identity-provider-redirector") | .id')
assert_eq "$(body_of "POST /realms/hub/authentication/executions/$redirector/config" '.config.defaultProvider')" "google" "redirector sends to the provider"
assert_eq "$(body_of "PUT /realms/hub" '.browserFlow')" "browser-sso-only" "realm bound to browser-sso-only"
assert_eq "$(grep -c '^PUT /realms/hub$' "$work/calls")" 1 "realm updated once"
for stub in "" '{"alias":"google","enabled":false}'; do
  reset_stub
  if STUB_IDP=$stub run_fn ensure_browser_flow hub '{"mode":"sso-only","identityProvider":"google"}' 2>/dev/null; then fail "sso-only must fail closed (provider '$stub')"; fi
  assert_eq "$(cat "$work/calls")" "GET /realms/hub/identity-provider/instances/google" "nothing changes without an enabled provider ('$stub')"
done
reset_stub
if run_fn ensure_browser_flow hub '{"mode":"sso-only"}' 2>/dev/null; then fail "sso-only without identityProvider must fail"; fi
if run_fn ensure_browser_flow hub '{"mode":"idp"}' 2>/dev/null; then fail "an unknown mode must fail"; fi
[ ! -s "$work/calls" ] || fail "invalid browserLogin reaches no API"

# enforce_declared_users: undeclared humans are disabled, declared ones enabled, service accounts and
# already-correct users untouched.
reset_stub
STUB_USERS='[{"id":"u1","username":"casey","enabled":true},{"id":"u2","username":"garrett","enabled":false},{"id":"u3","username":"legacy","enabled":true},{"id":"u4","username":"gone","enabled":false},{"id":"u5","username":"service-account-mcp","enabled":true,"serviceAccountClientId":"mcp"}]' \
  run_fn enforce_declared_users hub '["casey","garrett"]' 2>"$work/err" || fail "enforce_declared_users: $(cat "$work/err")"
assert_eq "$(grep '^PUT' "$work/calls" | paste -sd' ')" "PUT /realms/hub/users/u2 PUT /realms/hub/users/u3" "only garrett (enable) and legacy (disable) are written"
assert_eq "$(body_of "PUT /realms/hub/users/u2" '.enabled')" true "declared user enabled"
assert_eq "$(body_of "PUT /realms/hub/users/u3" '.enabled')" false "undeclared user disabled"
assert_eq "$(grep -c 'disabled undeclared user hub/legacy' "$work/log")" 1 "lockout is logged"
reset_stub
STUB_USERS='[{"id":"u1","username":"casey","enabled":true}]' run_fn enforce_declared_users hub '[]' 2>"$work/err" || fail "enforce with no declared users: $(cat "$work/err")"
assert_eq "$(body_of "PUT /realms/hub/users/u1" '.enabled')" false "no declared users disables every human"

pass
