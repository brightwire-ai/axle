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
assert_eq "$(jq -r '.hubRealm.passkeyRequired' "$work/realms.json")" false "passkeyRequired defaults false"
assert_eq "$(jq -r '.hubRealm.inviteEmail' "$work/realms.json")" false "inviteEmail defaults false"
bash -n "$work/bootstrap.sh" || fail "bootstrap.sh syntax error"
for skip in "" --skip-schema-validation; do
  # shellcheck disable=SC2086
  err=$(render $skip --set 'keycloak.realmBootstrap.hubRealm.identityProviders[0].providerId=google' \
    --set 'keycloak.realmBootstrap.hubRealm.identityProviders[0].postBrokerLogin=totp' 2>&1 >/dev/null) \
    && fail "an unknown postBrokerLogin must fail the render ($skip)"
  grep -q 'postBrokerLogin' <<<"$err" || fail "the render error names postBrokerLogin ($skip): $err"
  # shellcheck disable=SC2086
  err=$(render $skip --set 'keycloak.realmBootstrap.hubRealm.inviteEmail=true' --set 'mail.enabled=false' 2>&1 >/dev/null) \
    && fail "inviteEmail without mail.enabled must fail the render ($skip)"
  grep -q 'inviteEmail' <<<"$err" || fail "the render error names inviteEmail ($skip): $err"
done

for fn in ensure_flow ensure_group converge_executions converge_subflow converge_second_factor_subflows ensure_mfa_flow ensure_otp_flow ensure_second_factor_actions ensure_passkey_required ensure_idp invite_actions_for_user ensure_user; do
  sed -n "/^$fn() {\$/,/^}\$/p" "$work/bootstrap.sh" >> "$work/fns.sh"
  grep -q "^$fn() {\$" "$work/fns.sh" || fail "$fn not found in bootstrap.sh"
done

# Stub admin API for realm hub. Top-level flows in state/flows; the executions of each flow or sub-flow
# in state/execs.<alias> (level 0 only); required actions in state/ra.<alias>; the realm's WebAuthn
# relying-party name in state/rp. GET users answers $STUB_USERS, GET credentials of user <id> answers
# $STUB_CREDS[<id>]. Request log "$work/calls", bodies "$work/body.N".
reset_stub() {
  : > "$work/calls"; rm -rf "$work"/body* "$work/state" "$work/log" "$work/api"/second-factor-done.*; mkdir -p "$work/state"; echo '[]' > "$work/state/flows"
  echo keycloak > "$work/state/rp"
  echo '[{"id":"g-admins","name":"hub-admins"}]' > "$work/state/groups"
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
        "GET /realms/hub/users?max=1000&enabled=true&first="*)
          local first=${p##*first=}
          if [ "$first" = 0 ]; then printf '%s' "${STUB_USERS:-[]}" > "$WORK/out"
          else printf '%s' "${STUB_USERS_PAGE:-[]}" > "$WORK/out"; fi
          echo 200 ;;
        "GET /realms/hub/users?max=1000&enabled=true") printf '%s' "${STUB_USERS:-[]}" > "$WORK/out"; echo 200 ;;
        "GET /realms/hub/users?username="* )
          local uname=${p#/realms/hub/users?username=}; uname=${uname%&exact=true}
          if [ -f "$work/state/created_user" ]; then
            jq -sc --arg u "$uname" '[.[] | select(.username==$u)]' <(jq -c '.[]' <<<"${STUB_USERS:-[]}"; cat "$work/state/created_user") > "$WORK/out"
          else
            jq -c --arg u "$uname" '[.[] | select(.username==$u)]' <<<"${STUB_USERS:-[]}" > "$WORK/out"
          fi
          echo 200 ;;
        "POST /realms/hub/users")
          jq -c --arg id "u-new" --argjson b "$body" '{id:$id} + $b' <<<"$body" > "$work/state/created_user"
          echo 201 ;;
        "GET /realms/hub/users/"*/credentials)
          id=${p#/realms/hub/users/}; id=${id%/credentials}
          jq -c --arg id "$id" '.[$id] // []' <<<"${STUB_CREDS:-{\}}" > "$WORK/out"; echo 200 ;;
        "PUT /realms/hub/users/"*"/execute-actions-email")
          echo "${STUB_INVITE_CODE:-204}" ;;
        "PUT /realms/hub/users/"*"/groups/"*) echo 204 ;;
        "GET /realms/hub/users/"*)
          id=${p#/realms/hub/users/}
          local row
          row=$(jq -c --arg id "$id" 'first(.[] | select(.id==$id)) // empty' <<<"${STUB_USERS:-[]}")
          if [ -z "$row" ] && [ -f "$work/state/created_user" ]; then
            row=$(jq -c --arg id "$id" 'select(.id==$id)' "$work/state/created_user")
          fi
          if [ -n "$row" ]; then printf '%s' "$row" > "$WORK/out"; echo 200; else echo 404; fi ;;
        "PUT /realms/hub/users/"*)
          id=${p#/realms/hub/users/}
          if [ -f "$work/state/created_user" ] && jq -e --arg id "$id" '.id==$id' "$work/state/created_user" >/dev/null; then
            printf '%s' "$body" > "$work/state/created_user"
          fi
          echo 204 ;;
        "GET /realms/hub/groups?search="*)
          local gname=${p#/realms/hub/groups?search=}; gname=${gname%&exact=true}
          jq -c --arg g "$gname" '[.[] | select(.name==$g)]' "$work/state/groups" > "$WORK/out"; echo 200 ;;
        "POST /realms/hub/groups")
          jq -c --arg id "g-$n" --argjson b "$body" '. + [{id:$id, name:$b.name}]' "$work/state/groups" > "$work/state/x" && mv "$work/state/x" "$work/state/groups"
          echo 201 ;;
        "GET /realms/hub/groups/"*"/members?max=1000")
          printf '%s' "${STUB_GROUP_MEMBERS:-[]}" > "$WORK/out"; echo 200 ;;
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

# passkeyRequired stays off the enroll flows: every hub-realm user who enrolls
# still sets up OTP only. Leftover enroll webauthn-authenticator is disabled.
reset_stub
run_fn ensure_mfa_flow hub 2>"$work/err" || fail "ensure_mfa_flow enroll shape: $(cat "$work/err")"
assert_eq "$(execs broker-mfa-verify '.[] | "\(.providerId):\(.requirement)"' | paste -sd' ' -)" \
  "conditional-user-configured:REQUIRED webauthn-authenticator:ALTERNATIVE auth-otp-form:ALTERNATIVE auth-recovery-authn-code-form:ALTERNATIVE" \
  "broker-mfa-verify keeps OTP and recovery fallbacks"
assert_eq "$(execs broker-mfa-enroll '.[] | "\(.providerId):\(.requirement)"' | paste -sd' ' -)" \
  "conditional-sub-flow-executed:REQUIRED auth-otp-form:REQUIRED" \
  "broker-mfa-enroll stays OTP-only"
jq -c '. + [{id:"enroll-hwk", providerId:"webauthn-authenticator", displayName:"webauthn-authenticator", level:0, requirement:"REQUIRED", priority:30}]' \
  "$work/state/execs.broker-mfa-enroll" > "$work/state/x" && mv "$work/state/x" "$work/state/execs.broker-mfa-enroll"
: > "$work/calls"
run_fn ensure_mfa_flow hub 2>"$work/err" || fail "ensure_mfa_flow leftover enroll webauthn: $(cat "$work/err")"
assert_eq "$(execs broker-mfa-enroll '.[] | "\(.providerId):\(.requirement)"' | paste -sd' ' -)" \
  "conditional-sub-flow-executed:REQUIRED auth-otp-form:REQUIRED webauthn-authenticator:DISABLED" \
  "leftover enroll webauthn-authenticator is disabled"

# ensure_passkey_required: OTP-only hub admin gets webauthn-register (keeping existing actions);
# passkey-enrolled (webauthn or webauthn-passwordless), already-pending, disabled, service accounts,
# and non-hub-admins are untouched.
PK_USERS='[{"id":"u1","username":"otp-only","enabled":true,"requiredActions":["UPDATE_PROFILE"]},
           {"id":"u2","username":"has-webauthn","enabled":true,"requiredActions":[]},
           {"id":"u3","username":"has-passkey","enabled":true,"requiredActions":[]},
           {"id":"u4","username":"already-pending","enabled":true,"requiredActions":["webauthn-register"]},
           {"id":"u5","username":"disabled-admin","enabled":false,"requiredActions":[]},
           {"id":"sa","username":"service-account-x","enabled":true,"serviceAccountClientId":"x"},
           {"id":"u6","username":"non-admin","enabled":true,"requiredActions":[]}]'
PK_MEMBERS='[{"id":"u1","username":"otp-only"},
             {"id":"u2","username":"has-webauthn"},
             {"id":"u3","username":"has-passkey"},
             {"id":"u4","username":"already-pending"},
             {"id":"u5","username":"disabled-admin"},
             {"id":"sa","username":"service-account-x"}]'
PK_CREDS='{"u1":[{"type":"otp"}],"u2":[{"type":"webauthn"}],"u3":[{"type":"webauthn-passwordless"}],"u6":[{"type":"otp"}]}'
reset_stub
STUB_USERS=$PK_USERS STUB_GROUP_MEMBERS=$PK_MEMBERS STUB_CREDS=$PK_CREDS run_fn ensure_passkey_required hub hub-admins 2>"$work/err" \
  || fail "ensure_passkey_required: $(cat "$work/err")"
assert_eq "$(body_of "PUT /realms/hub/users/u1" '.requiredActions | join(",")')" "UPDATE_PROFILE,webauthn-register" "OTP-only hub admin gets webauthn-register preserving existing actions"
assert_eq "$(body_of "PUT /realms/hub/users/u1" 'keys | join(",")')" requiredActions "passkey PUT touches requiredActions only"
for u in u2 u3 u4 u5 sa u6; do
  ! grep -q "^PUT /realms/hub/users/$u\$" "$work/calls" || fail "user $u must not get webauthn-register"
done
! grep -q "^GET /realms/hub/users/u4/credentials\$" "$work/calls" || fail "pending user skipped before credentials read"
! grep -q "^GET /realms/hub/users/u5/credentials\$" "$work/calls" || fail "disabled user skipped before credentials read"
! grep -q "^GET /realms/hub/users/sa/credentials\$" "$work/calls" || fail "service account skipped before credentials read"
assert_eq "$(jq -r .enabled "$work/state/ra.webauthn-register")" true "webauthn-register enabled"
assert_eq "$(cat "$work/state/rp")" "Axle hub" "RP name set"
# Rerun is idempotent when u1 now has webauthn-register.
PK_USERS_2=$(jq -c 'map(if .id=="u1" then .requiredActions += ["webauthn-register"] else . end)' <<<"$PK_USERS")
: > "$work/calls"
STUB_USERS=$PK_USERS_2 STUB_GROUP_MEMBERS=$PK_MEMBERS STUB_CREDS=$PK_CREDS run_fn ensure_passkey_required hub hub-admins 2>"$work/err" \
  || fail "ensure_passkey_required rerun: $(cat "$work/err")"
! grep -q "^PUT /realms/hub/users/" "$work/calls" || fail "passkeyRequired rerun updates no user"

# ensure_user with inviteEmail: sends execute-actions-email once on creation after group membership.
reset_stub
NEW_USER='{"username":"newadmin","email":"newadmin@example.test","groups":["hub-admins"]}'
STUB_USERS='[]' run_fn ensure_user hub "$NEW_USER" true false hub-admins 2>"$work/err" \
  || fail "ensure_user inviteEmail=true: $(cat "$work/err")"
assert_eq "$(body_of "PUT /realms/hub/users/u-new/execute-actions-email" 'join(",")')" "CONFIGURE_TOTP,CONFIGURE_RECOVERY_AUTHN_CODES" \
  "default invite email actions"
grp_line=$(grep -n "^PUT /realms/hub/users/u-new/groups/g-admins\$" "$work/calls" | cut -d: -f1)
mail_line=$(grep -n "^PUT /realms/hub/users/u-new/execute-actions-email\$" "$work/calls" | cut -d: -f1)
[ "$grp_line" -lt "$mail_line" ] || fail "group assigned before invite email sent"
# After creation, simulate stub returning the user on rerun: no second email.
reset_stub
STUB_USERS='[{"id":"u-new","username":"newadmin","email":"newadmin@example.test"}]' \
  run_fn ensure_user hub "$NEW_USER" true true hub-admins 2>"$work/err" \
  || fail "ensure_user existing user: $(cat "$work/err")"
! grep -q "execute-actions-email" "$work/calls" || fail "existing user must not be re-emailed"
# Creation with passkeyRequired=true appends webauthn-register for hub-admins.
reset_stub
STUB_USERS='[]' run_fn ensure_user hub "$NEW_USER" true true hub-admins 2>"$work/err" \
  || fail "ensure_user passkeyRequired=true: $(cat "$work/err")"
assert_eq "$(body_of "PUT /realms/hub/users/u-new/execute-actions-email" 'join(",")')" \
  "CONFIGURE_TOTP,CONFIGURE_RECOVERY_AUTHN_CODES,webauthn-register" "passkeyRequired invite actions"
# Explicit requiredActions are preserved.
reset_stub
STUB_USERS='[]' run_fn ensure_user hub '{"username":"newadmin","email":"newadmin@example.test","groups":["hub-admins"],"requiredActions":["UPDATE_PASSWORD","CONFIGURE_TOTP"]}' true true hub-admins 2>"$work/err" \
  || fail "ensure_user explicit actions: $(cat "$work/err")"
assert_eq "$(body_of "PUT /realms/hub/users/u-new/execute-actions-email" 'join(",")')" \
  "UPDATE_PASSWORD,CONFIGURE_TOTP,webauthn-register" "explicit actions kept plus webauthn-register"
# inviteEmail=false sends no email.
reset_stub
STUB_USERS='[]' run_fn ensure_user hub "$NEW_USER" false true hub-admins 2>"$work/err" \
  || fail "ensure_user inviteEmail=false: $(cat "$work/err")"
! grep -q "execute-actions-email" "$work/calls" || fail "inviteEmail=false must not send mail"
# Mail failure warns, exits 0, and records axle.inviteEmailFailed for a later retry.
# The user PUT writes the full representation so pending required actions survive.
reset_stub
FAIL_USER='{"username":"newadmin","email":"newadmin@example.test","groups":["hub-admins"],"requiredActions":["UPDATE_PASSWORD","CONFIGURE_TOTP"]}'
STUB_USERS='[]' STUB_INVITE_CODE=500 run_fn ensure_user hub "$FAIL_USER" true false hub-admins 2>"$work/err" \
  || fail "ensure_user mail failure must not fail bootstrap: $(cat "$work/err")"
grep -q "WARN:.*onboarding invite email.*HTTP 500" "$work/log" || fail "expected warning on invite mail HTTP 500: $(cat "$work/log")"
assert_eq "$(body_of "PUT /realms/hub/users/u-new" '.attributes["axle.inviteEmailFailed"] | join(",")')" true \
  "mail failure records axle.inviteEmailFailed"
assert_eq "$(body_of "PUT /realms/hub/users/u-new" '.requiredActions | join(",")')" "UPDATE_PASSWORD,CONFIGURE_TOTP" \
  "setting the invite retry marker keeps existing required actions"
assert_eq "$(body_of "PUT /realms/hub/users/u-new" '[.username, .email, (.enabled|tostring)] | join(",")')" \
  "newadmin,newadmin@example.test,true" "setting the invite retry marker keeps the rest of the user record"
# A later run retries the invite when that attribute is set, then clears it.
reset_stub
STUB_USERS='[{"id":"u-new","username":"newadmin","email":"newadmin@example.test","enabled":true,"requiredActions":["UPDATE_PASSWORD","webauthn-register"],"attributes":{"axle.inviteEmailFailed":["true"]}}]' \
  run_fn ensure_user hub "$NEW_USER" true false hub-admins 2>"$work/err" \
  || fail "ensure_user invite retry: $(cat "$work/err")"
grep -q "^PUT /realms/hub/users/u-new/execute-actions-email\$" "$work/calls" || fail "failed invite must be retried"
assert_eq "$(body_of "PUT /realms/hub/users/u-new" '.attributes["axle.inviteEmailFailed"] // empty')" "" \
  "successful retry clears axle.inviteEmailFailed"
assert_eq "$(body_of "PUT /realms/hub/users/u-new" '.requiredActions | join(",")')" "UPDATE_PASSWORD,webauthn-register" \
  "clearing the invite retry marker keeps existing required actions"
assert_eq "$(body_of "PUT /realms/hub/users/u-new" '[.username, .email, (.enabled|tostring)] | join(",")')" \
  "newadmin,newadmin@example.test,true" "clearing the invite retry marker keeps the rest of the user record"
# A retry that fails again re-records the marker without dropping required actions.
reset_stub
STUB_USERS='[{"id":"u-new","username":"newadmin","email":"newadmin@example.test","enabled":true,"requiredActions":["UPDATE_PASSWORD","webauthn-register"],"attributes":{"axle.inviteEmailFailed":["true"]}}]' \
  STUB_INVITE_CODE=500 run_fn ensure_user hub "$NEW_USER" true false hub-admins 2>"$work/err" \
  || fail "ensure_user invite retry failure must not fail bootstrap: $(cat "$work/err")"
assert_eq "$(body_of "PUT /realms/hub/users/u-new" '.attributes["axle.inviteEmailFailed"] | join(",")')" true \
  "failed retry keeps axle.inviteEmailFailed"
assert_eq "$(body_of "PUT /realms/hub/users/u-new" '.requiredActions | join(",")')" "UPDATE_PASSWORD,webauthn-register" \
  "re-setting the invite retry marker keeps existing required actions"

# ensure_otp_flow (password-mode realms): same verify/enroll shape as broker-mfa, plus legacy upgrade.
reset_stub
STUB_USERS=$USERS STUB_CREDS=$CREDS run_fn ensure_otp_flow hub 2>"$work/err" >/dev/null \
  || fail "ensure_otp_flow fresh: $(cat "$work/err")"
assert_eq "$(execs operator-otp '.[] | "\((.providerId // .displayName)):\(.requirement):\(.priority)"' | paste -sd' ' -)" \
  "auth-username-password-form:REQUIRED:10 operator-otp-verify:CONDITIONAL:20 operator-otp-enroll:CONDITIONAL:30" \
  "operator-otp shape matches broker-mfa after username/password"
assert_eq "$(execs operator-otp-verify '.[] | "\(.providerId):\(.requirement)"' | paste -sd' ' -)" \
  "conditional-user-configured:REQUIRED webauthn-authenticator:ALTERNATIVE auth-otp-form:ALTERNATIVE auth-recovery-authn-code-form:ALTERNATIVE" \
  "operator-otp-verify: passkey, OTP or recovery code"
assert_eq "$(execs operator-otp-enroll '.[] | "\(.providerId):\(.requirement)"' | paste -sd' ' -)" \
  "conditional-sub-flow-executed:REQUIRED auth-otp-form:REQUIRED" \
  "operator-otp-enroll: OTP when verify did not run"
assert_eq "$(cfg_of operator-otp-enroll conditional-sub-flow-executed)" '{"flow_to_check":"operator-otp-verify","check_result":"not-executed"}' \
  "operator-otp-enroll checks operator-otp-verify"
assert_eq "$(cfg_of operator-otp auth-username-password-form | jq -r '."default.reference.value"')" pwd "operator-otp password amr"
assert_eq "$(cfg_of operator-otp-verify webauthn-authenticator | jq -r '."default.reference.value"')" hwk "operator-otp passkey amr"
assert_eq "$(cfg_of operator-otp-verify auth-otp-form | jq -r '."default.reference.value"')" otp "operator-otp OTP amr"
assert_eq "$(cfg_of operator-otp-verify auth-recovery-authn-code-form | jq -r '."default.reference.value"')" otp "operator-otp recovery amr"
assert_eq "$(body_of "PUT /realms/hub/users/u1" '.requiredActions | join(",")')" CONFIGURE_RECOVERY_AUTHN_CODES \
  "ensure_otp_flow enables second-factor actions and backfills recovery codes"
# Once per realm: a second call in the same Job does not list users again.
: > "$work/calls"
STUB_USERS=$USERS STUB_CREDS=$CREDS run_fn ensure_otp_flow hub 2>"$work/err" >/dev/null \
  || fail "ensure_otp_flow once-per-realm: $(cat "$work/err")"
! grep -q "^GET /realms/hub/users?max=1000&enabled=true" "$work/calls" || fail "second-factor backfill must run once per realm"
# Recovery-code backfill pages past 1000 enabled users instead of failing the Job.
reset_stub
PAGE1=$(jq -nc '[range(1000) | {id:("p"+tostring), username:("page"+tostring), requiredActions:[]}]')
STUB_USERS=$PAGE1 STUB_USERS_PAGE='[{"id":"u1","username":"example-admin","requiredActions":[]}]' STUB_CREDS='{"u1":[{"type":"otp"}]}' \
  run_fn ensure_second_factor_actions hub 2>"$work/err" \
  || fail "ensure_second_factor_actions paged users: $(cat "$work/err")"
grep -q "^GET /realms/hub/users?max=1000&enabled=true&first=1000\$" "$work/calls" || fail "backfill must page past 1000 users"
assert_eq "$(body_of "PUT /realms/hub/users/u1" '.requiredActions | join(",")')" CONFIGURE_RECOVERY_AUTHN_CODES \
  "paged user without recovery codes is backfilled"
# Legacy upgrade: existing top-level auth-otp-form is disabled without touching sub-flow auth-otp-form.
# The last sub-flow PUT precedes the legacy DISABLED PUT.
reset_stub
STUB_USERS='[]' run_fn ensure_otp_flow hub 2>"$work/err" >/dev/null \
  || fail "ensure_otp_flow before legacy upgrade: $(cat "$work/err")"
jq -c '. + [{id:"legacy-otp", providerId:"auth-otp-form", displayName:"auth-otp-form", level:0, requirement:"REQUIRED", priority:20}]' \
  "$work/state/execs.operator-otp" > "$work/state/x" && mv "$work/state/x" "$work/state/execs.operator-otp"
: > "$work/calls"
STUB_USERS='[]' run_fn ensure_otp_flow hub 2>"$work/err" >/dev/null \
  || fail "ensure_otp_flow legacy upgrade: $(cat "$work/err")"
assert_eq "$(execs operator-otp '.[] | select(.id=="legacy-otp") | .requirement')" DISABLED "legacy top-level auth-otp-form disabled"
assert_eq "$(execs operator-otp-verify '.[] | select(.providerId=="auth-otp-form") | .requirement')" ALTERNATIVE "sub-flow verify auth-otp-form kept ALTERNATIVE"
assert_eq "$(execs operator-otp-enroll '.[] | "\(.providerId):\(.requirement)"' | paste -sd' ' -)" \
  "conditional-sub-flow-executed:REQUIRED auth-otp-form:REQUIRED" \
  "operator-otp-enroll stays OTP-only"
legacy_n=""
while IFS= read -r n; do
  req=$(jq -r '.requirement // empty' "$work/body.$n" 2>/dev/null || true)
  id=$(jq -r '.id // empty' "$work/body.$n" 2>/dev/null || true)
  [ "$id" = legacy-otp ] && [ "$req" = DISABLED ] && legacy_n=$n
done < <(grep -n -x -F "PUT /realms/hub/authentication/flows/operator-otp/executions" "$work/calls" | cut -d: -f1)
[ -n "$legacy_n" ] || fail "legacy DISABLED PUT missing"
last_sub=0
for path in \
  "PUT /realms/hub/authentication/flows/operator-otp-verify/executions" \
  "PUT /realms/hub/authentication/flows/operator-otp-enroll/executions" \
  "PUT /realms/hub/authentication/flows/operator-otp/executions"; do
  n=$(grep -n -x -F "$path" "$work/calls" | cut -d: -f1 | while read -r i; do
    id=$(jq -r '.id // empty' "$work/body.$i" 2>/dev/null || true)
    [ "$id" = legacy-otp ] && continue
    printf '%s\n' "$i"
  done | tail -1)
  [ -n "$n" ] && [ "$n" -gt "$last_sub" ] && last_sub=$n
done
[ "$last_sub" -gt 0 ] && [ "$last_sub" -lt "$legacy_n" ] || fail "last sub-flow PUT ($last_sub) must precede legacy DISABLED PUT ($legacy_n)"
# Rerun creates no flow or execution.
: > "$work/calls"
STUB_USERS='[]' run_fn ensure_otp_flow hub 2>"$work/err" >/dev/null \
  || fail "ensure_otp_flow rerun: $(cat "$work/err")"
! grep -qE "^POST /realms/hub/authentication/(flows|flows/.*/executions/(flow|execution))\$" "$work/calls" || fail "ensure_otp_flow rerun creates nothing"
jq -c '. + [{id:"enroll-hwk", providerId:"webauthn-authenticator", displayName:"webauthn-authenticator", level:0, requirement:"REQUIRED", priority:30}]' \
  "$work/state/execs.operator-otp-enroll" > "$work/state/x" && mv "$work/state/x" "$work/state/execs.operator-otp-enroll"
STUB_USERS='[]' run_fn ensure_otp_flow hub 2>"$work/err" >/dev/null \
  || fail "ensure_otp_flow leftover enroll webauthn: $(cat "$work/err")"
assert_eq "$(execs operator-otp-enroll '.[] | "\(.providerId):\(.requirement)"' | paste -sd' ' -)" \
  "conditional-sub-flow-executed:REQUIRED auth-otp-form:REQUIRED webauthn-authenticator:DISABLED" \
  "operator-otp-enroll leftover webauthn-authenticator is disabled"

pass
