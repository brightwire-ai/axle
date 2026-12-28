#!/usr/bin/env bash
# postBrokerLogin mfa from the rendered realm-bootstrap script, run against a stateful stub admin API:
# ensure_idp converges broker-mfa (verify sub-flow: passkey, OTP or recovery code; enroll sub-flow: OTP
# for a user with none), enables the second-factor required actions, chains recovery codes after OTP
# setup, names the WebAuthn relying party, asks existing OTP/passkey users without recovery codes to save
# them, and binds the provider to the flow. A second run creates nothing.
# The flow itself was proven against Keycloak 26.7.4 in a browser: enroll, OTP, recovery
# code, passkey, admin reset and the recovery-code backfill. Re-verify in a browser after upgrading
# fleets to Keycloak 26.8.4.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
render \
  --set 'keycloak.realmBootstrap.hubRealm.identityProviders[0].providerId=google' \
  --set 'keycloak.realmBootstrap.hubRealm.identityProviders[0].postBrokerLogin=mfa' > "$work/render.yaml"
python3 - "$work/render.yaml" "$work" <<'PY'
import sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "ConfigMap" and "bootstrap.sh" in d.get("data", {}):
        open(sys.argv[2] + "/bootstrap.sh", "w").write(d["data"]["bootstrap.sh"])
        open(sys.argv[2] + "/realms.json", "w").write(d["data"]["realms.json"])
PY
assert_eq "$(jq -r '.hubRealm.identityProviders[0].postBrokerLogin' "$work/realms.json")" mfa "postBrokerLogin mfa in realms.json"
bash -n "$work/bootstrap.sh" || fail "bootstrap.sh syntax error"
for skip in "" --skip-schema-validation; do
  # shellcheck disable=SC2086
  err=$(render $skip --set 'keycloak.realmBootstrap.hubRealm.identityProviders[0].providerId=google' \
    --set 'keycloak.realmBootstrap.hubRealm.identityProviders[0].postBrokerLogin=totp' 2>&1 >/dev/null) \
    && fail "an unknown postBrokerLogin must fail the render ($skip)"
  grep -q 'postBrokerLogin' <<<"$err" || fail "the render error names postBrokerLogin ($skip): $err"
done

for fn in ensure_flow converge_executions converge_subflow ensure_mfa_flow ensure_second_factor_actions ensure_idp; do
  sed -n "/^$fn() {\$/,/^}\$/p" "$work/bootstrap.sh" >> "$work/fns.sh"
  grep -q "^$fn() {\$" "$work/fns.sh" || fail "$fn not found in bootstrap.sh"
done

# Stub admin API for realm hub. Top-level flows in state/flows; the executions of each flow or sub-flow
# in state/execs.<alias> (level 0 only); required actions in state/ra.<alias>; the realm's WebAuthn
# relying-party name in state/rp. GET users answers $STUB_USERS, GET credentials of user <id> answers
# $STUB_CREDS[<id>]. Request log "$work/calls", bodies "$work/body.N".
reset_stub() {
  : > "$work/calls"; rm -rf "$work"/body* "$work/state"; mkdir -p "$work/state"; echo '[]' > "$work/state/flows"
  echo keycloak > "$work/state/rp"
}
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
          jq -c --arg id "f$n" --argjson b "$body" '. + [{id:$id, alias:$b.alias, builtIn:false}]' "$work/state/flows" > "$work/state/x" && mv "$work/state/x" "$work/state/flows"
          echo '[]' > "$work/state/execs.$(jq -r .alias <<<"$body")"; echo 201 ;;
        "GET /realms/hub/authentication/flows/"*/executions)
          alias=${p#/realms/hub/authentication/flows/}; alias=${alias%/executions}
          [ -f "$work/state/execs.$alias" ] || { echo 404; return; }
          cp "$work/state/execs.$alias" "$WORK/out"; echo 200 ;;
        "POST /realms/hub/authentication/flows/"*/executions/flow)
          alias=${p#/realms/hub/authentication/flows/}; alias=${alias%/executions/flow}
          jq -c --arg id "s$n" --argjson b "$body" '. + [{id:$id, displayName:$b.alias, level:0, authenticationFlow:true, requirement:"DISABLED", priority:0}]' "$work/state/execs.$alias" > "$work/state/x" && mv "$work/state/x" "$work/state/execs.$alias"
          echo '[]' > "$work/state/execs.$(jq -r .alias <<<"$body")"; echo 201 ;;
        "POST /realms/hub/authentication/flows/"*/executions/execution)
          alias=${p#/realms/hub/authentication/flows/}; alias=${alias%/executions/execution}
          jq -c --arg id "e$n" --argjson b "$body" '. + [{id:$id, providerId:$b.provider, displayName:$b.provider, level:0, requirement:"DISABLED", priority:0}]' "$work/state/execs.$alias" > "$work/state/x" && mv "$work/state/x" "$work/state/execs.$alias"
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
        "PUT /realms/hub/authentication/required-actions/CONFIGURE_TOTP/config") echo 204 ;;
        "GET /realms/hub/authentication/required-actions/"*)
          alias=${p##*/}
          if [ -f "$work/state/ra.$alias" ]; then cp "$work/state/ra.$alias" "$WORK/out"; else jq -nc --arg a "$alias" '{alias:$a, enabled:false, defaultAction:false}' > "$WORK/out"; fi
          echo 200 ;;
        "PUT /realms/hub/authentication/required-actions/"*) printf '%s' "$body" > "$work/state/ra.${p##*/}"; echo 204 ;;
        "GET /realms/hub") jq -nc --arg rp "$(cat "$work/state/rp")" '{realm:"hub", displayName:"Axle hub", webAuthnPolicyRpEntityName:$rp}' > "$WORK/out"; echo 200 ;;
        "PUT /realms/hub") jq -r .webAuthnPolicyRpEntityName <<<"$body" > "$work/state/rp"; echo 204 ;;
        "GET /realms/hub/users?max=1000&enabled=true") printf '%s' "${STUB_USERS:-[]}" > "$WORK/out"; echo 200 ;;
        "GET /realms/hub/users/"*/credentials)
          id=${p#/realms/hub/users/}; id=${id%/credentials}
          jq -c --arg id "$id" '.[$id] // []' <<<"${STUB_CREDS:-{\}}" > "$WORK/out"; echo 200 ;;
        "PUT /realms/hub/users/"*) echo 204 ;;
        "GET /realms/hub/identity-provider/instances/google") echo 404 ;;
        "POST /realms/hub/identity-provider/instances") echo 201 ;;
        *) echo "stub: unexpected $m $p" >&2; echo 500 ;;
      esac
    }
    # shellcheck disable=SC1091
    source "$work/fns.sh"
    "$@"
  )
}
body_of() {
  local n; n=$(grep -n -x -F "$1" "$work/calls" | tail -1 | cut -d: -f1)
  [ -n "$n" ] || fail "no call $1"
  jq -r "$2" "$work/body.$n"
}
execs() { jq -r "$2" "$work/state/execs.$1"; }
cfg_of() {  # cfg_of FLOW PROVIDER: the config body POSTed for that execution
  local id n
  id=$(jq -r --arg p "$2" '.[] | select(.providerId==$p) | .id' "$work/state/execs.$1")
  n=$(grep -n -x -F "POST /realms/hub/authentication/executions/$id/config" "$work/calls" | tail -1 | cut -d: -f1)
  [ -n "$n" ] || fail "no config for $2 in $1"
  jq -c .config "$work/body.$n"
}

export GOOGLE_IDP_CLIENT_ID=cid GOOGLE_IDP_CLIENT_SECRET=csec
USERS='[{"id":"u1","username":"casey","requiredActions":[]},
        {"id":"u2","username":"garrett","requiredActions":["UPDATE_PROFILE"]},
        {"id":"u3","username":"newcomer"},
        {"id":"u4","username":"pending","requiredActions":["CONFIGURE_RECOVERY_AUTHN_CODES"]},
        {"id":"u5","username":"keyonly"},
        {"id":"sa","username":"service-account-x","serviceAccountClientId":"x"}]'
CREDS='{"u1":[{"type":"otp"}],"u2":[{"type":"otp"},{"type":"recovery-authn-codes"}],"u3":[],"u5":[{"type":"webauthn"}],"sa":[{"type":"otp"}]}'

reset_stub
STUB_USERS=$USERS STUB_CREDS=$CREDS run_fn ensure_idp hub '{"alias":"google","providerId":"google","postBrokerLogin":"mfa"}' 2>"$work/err" \
  || fail "ensure_idp postBrokerLogin mfa: $(cat "$work/err")"

# Flow shape: one top-level flow with two conditional sub-flows, verify first.
assert_eq "$(jq -r '.[].alias' "$work/state/flows")" broker-mfa "one top-level flow"
assert_eq "$(execs broker-mfa '.[] | "\(.displayName):\(.requirement):\(.priority)"' | paste -sd' ' -)" \
  "broker-mfa-verify:CONDITIONAL:10 broker-mfa-enroll:CONDITIONAL:20" "verify before enroll, both conditional"
assert_eq "$(execs broker-mfa-verify '.[] | "\(.providerId):\(.requirement)"' | paste -sd' ' -)" \
  "conditional-user-configured:REQUIRED webauthn-authenticator:ALTERNATIVE auth-otp-form:ALTERNATIVE auth-recovery-authn-code-form:ALTERNATIVE" \
  "verify: any one enrolled factor"
assert_eq "$(execs broker-mfa-enroll '.[] | "\(.providerId):\(.requirement)"' | paste -sd' ' -)" \
  "conditional-sub-flow-executed:REQUIRED auth-otp-form:REQUIRED" "enroll: OTP when verify did not run"
assert_eq "$(cfg_of broker-mfa-enroll conditional-sub-flow-executed)" '{"flow_to_check":"broker-mfa-verify","check_result":"not-executed"}' "enroll is the else branch of verify"
assert_eq "$(cfg_of broker-mfa-verify webauthn-authenticator | jq -r '."default.reference.value"')" hwk "passkey sign-in reports amr hwk"
assert_eq "$(cfg_of broker-mfa-verify auth-otp-form | jq -r '."default.reference.value"')" otp "OTP sign-in reports amr otp"
assert_eq "$(cfg_of broker-mfa-verify auth-recovery-authn-code-form | jq -r '."default.reference.value"')" otp "recovery code reports amr otp"
assert_eq "$(cfg_of broker-mfa-enroll auth-otp-form | jq -r '."default.reference.value"')" otp "enroll OTP reports amr otp"

# Realm: required actions on, codes chained after OTP, relying party named, provider bound last.
for a in CONFIGURE_TOTP CONFIGURE_RECOVERY_AUTHN_CODES webauthn-register; do
  assert_eq "$(jq -r .enabled "$work/state/ra.$a")" true "required action $a enabled"
done
assert_eq "$(body_of "PUT /realms/hub/authentication/required-actions/CONFIGURE_TOTP/config" '.config["add-recovery-codes"]')" true "recovery codes chained after OTP setup"
assert_eq "$(cat "$work/state/rp")" "Axle hub" "WebAuthn relying party is the realm display name"
assert_eq "$(body_of "POST /realms/hub/identity-provider/instances" .postBrokerLoginFlowAlias)" broker-mfa "provider bound to broker-mfa"
first_ra=$(grep -n "required-actions" "$work/calls" | head -1 | cut -d: -f1)
idp=$(grep -n "^POST /realms/hub/identity-provider/instances\$" "$work/calls" | cut -d: -f1)
[ "$first_ra" -lt "$idp" ] || fail "the realm is prepared before the provider is bound"

# Backfill: OTP or passkey without codes gets the action; has codes, nothing enrolled, already pending
# and service accounts are left alone. Existing required actions are kept.
assert_eq "$(body_of "PUT /realms/hub/users/u1" '.requiredActions | join(",")')" CONFIGURE_RECOVERY_AUTHN_CODES "OTP user without codes"
assert_eq "$(body_of "PUT /realms/hub/users/u5" '.requiredActions | join(",")')" CONFIGURE_RECOVERY_AUTHN_CODES "passkey user without codes"
assert_eq "$(body_of "PUT /realms/hub/users/u5" 'keys | join(",")')" requiredActions "the user PUT touches requiredActions only"
for u in u2 u3 u4 sa; do
  ! grep -q "^PUT /realms/hub/users/$u\$" "$work/calls" || fail "user $u must not change"
done
! grep -q "^GET /realms/hub/users/u4/credentials\$" "$work/calls" || fail "a pending user is skipped before its credentials are read"
! grep -q "^GET /realms/hub/users/sa/credentials\$" "$work/calls" || fail "service accounts are skipped"
! grep -qE "^(DELETE|POST) /realms/hub/users" "$work/calls" || fail "credentials are never created or deleted"

# Second run against the same state: nothing created, nothing enabled again, the realm left as named.
: > "$work/calls"
STUB_USERS='[]' run_fn ensure_mfa_flow hub 2>"$work/err" || fail "ensure_mfa_flow rerun: $(cat "$work/err")"
! grep -qE "^POST /realms/hub/authentication/(flows|flows/.*/executions/(flow|execution))\$" "$work/calls" || fail "rerun creates no flow or execution"
! grep -qE "^PUT /realms/hub/authentication/required-actions/(CONFIGURE_TOTP|CONFIGURE_RECOVERY_AUTHN_CODES|webauthn-register)\$" "$work/calls" || fail "rerun enables nothing again"
! grep -q "^PUT /realms/hub\$" "$work/calls" || fail "rerun keeps a relying-party name already set"
assert_eq "$(grep -c "^PUT /realms/hub/authentication/flows/broker-mfa-verify/executions\$" "$work/calls")" 4 "rerun re-applies verify requirements"
assert_eq "$(grep -c "^PUT /realms/hub/authentication/config/" "$work/calls")" 5 "rerun updates the five configs in place"

# A relying-party name set by hand is kept on a fresh realm too.
reset_stub; echo "Brightwire hub" > "$work/state/rp"
run_fn ensure_second_factor_actions hub 2>"$work/err" || fail "ensure_second_factor_actions: $(cat "$work/err")"
assert_eq "$(cat "$work/state/rp")" "Brightwire hub" "an existing relying-party name is kept"
unset GOOGLE_IDP_CLIENT_ID GOOGLE_IDP_CLIENT_SECRET

pass
