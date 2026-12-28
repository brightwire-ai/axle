#!/usr/bin/env bash
# ensure_idp from the rendered realm-bootstrap script, run against a stub admin API: the identity
# provider body it POSTs (new) or PUTs (existing), credentials from the environment only; for microsoft
# also the realm user-profile e-mail lock and the userPrincipalName e-mail mapper it converges first.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
render \
  --set 'keycloak.realmBootstrap.tenantRealms[0].slug=alpha' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].providerId=google' > "$work/render.yaml"
python3 - "$work/render.yaml" > "$work/bootstrap.sh" <<'PY'
import sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "ConfigMap" and "bootstrap.sh" in d.get("data", {}):
        print(d["data"]["bootstrap.sh"])
PY
for fn in ensure_idp lock_email ensure_upn_email_mapper; do
  sed -n "/^$fn() {\$/,/^}\$/p" "$work/bootstrap.sh" >> "$work/ensure_idp.sh"
  grep -q "^$fn() {\$" "$work/ensure_idp.sh" || fail "$fn not found in bootstrap.sh"
done
# The Job mounts dedicated secrets at /idp/<name>/. Tests use the work directory.
# shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
grep -q '/idp/${cs}/clientId' "$work/bootstrap.sh" || fail "bootstrap reads /idp/<credentialsSecret>/clientId"
grep -q 'MICROSOFT_IDP_CLIENT_ID:?' "$work/bootstrap.sh" || fail "shared microsoft credentials stay on the env branch"
sed "s|/idp/|${work}/idp/|g" "$work/ensure_idp.sh" > "$work/ensure_idp.local.sh"
mv "$work/ensure_idp.local.sh" "$work/ensure_idp.sh"

# run_idp SPEC [EXISTING_JSON]: calls ensure_idp for realm alpha in a subshell. Without EXISTING_JSON the
# stub GET on the IdP answers 404 (create) until ensure_idp has POSTed one, then 200 and that body; with
# it, 200 and that representation (update). GET users/profile answers $STUB_PROFILE, GET .../mappers
# $STUB_MAPPERS; STUB_MAPPER_FAIL=1 makes the mapper POST fail. The request log is "$work/calls"
# (METHOD PATH), the body of call N "$work/body.N" and the last body "$work/body".
PROFILE='{"attributes":[{"name":"username","permissions":{"view":["admin","user"],"edit":["admin","user"]}},{"name":"email","validations":{"email":{}},"permissions":{"view":["admin","user"],"edit":["admin","user"]}},{"name":"firstName","permissions":{"view":["admin","user"],"edit":["admin","user"]}}],"groups":[{"name":"user-metadata"}]}'
run_idp() {
  # Not `existing`: ensure_idp declares that local, and bash scoping is dynamic.
  local spec=$1 stub_existing=${2:-}
  : > "$work/calls"; rm -f "$work"/body* "$work/created"
  (
    WORK="$work/api"; mkdir -p "$WORK"
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    log() { :; }
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    fail() { echo "ensure_idp: $*" >&2; exit 1; }
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    login() { :; }
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    expect() { [[ "$1" =~ ^($2)$ ]] || fail "$3: HTTP $1"; }
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    api() {
      printf '%s %s\n' "$1" "$2" >> "$work/calls"
      local n; n=$(wc -l < "$work/calls")
      case "$1 $2" in
        "GET /realms/alpha/users/profile") printf '%s' "${STUB_PROFILE:-$PROFILE}" > "$WORK/out"; echo 200; return ;;
        "GET "*/mappers) printf '%s' "${STUB_MAPPERS:-[]}" > "$WORK/out"; echo 200; return ;;
      esac
      if [ "$1" = GET ]; then
        if [ -n "$stub_existing" ]; then printf '%s' "$stub_existing" > "$WORK/out"; echo 200
        elif [ -f "$work/created" ]; then jq -c '. + {internalId:"new"}' "$work/created" > "$WORK/out"; echo 200
        else echo 404; fi
        return
      fi
      printf '%s' "${3:-}" > "$work/body.$n"; printf '%s' "${3:-}" > "$work/body"
      case "$1 $2" in
        "POST /realms/alpha/identity-provider/instances") printf '%s' "$3" > "$work/created"; echo 201 ;;
        "POST "*/mappers) if [ -n "${STUB_MAPPER_FAIL:-}" ]; then echo 400; else echo 201; fi ;;
        "PUT /realms/alpha/users/profile") echo 200 ;;
        POST*) echo 201 ;;
        *) echo 204 ;;
      esac
    }
    # shellcheck disable=SC1091
    source "$work/ensure_idp.sh"
    ensure_idp alpha "$spec"
  )
}
body() { jq -r "$1" "$work/body"; }
# body_of "METHOD PATH" JQ: the body of the last such call.
body_of() {
  local n; n=$(grep -n -x -F "$1" "$work/calls" | tail -1 | cut -d: -f1)
  [ -n "$n" ] || fail "no call $1"
  jq -r "$2" "$work/body.$n"
}

# Google: created with the platform credentials from the environment; an explicit false stays false.
export GOOGLE_IDP_CLIENT_ID=google-cid GOOGLE_IDP_CLIENT_SECRET=google-csec
run_idp '{"alias":"google","providerId":"google","enabled":true,"trustEmail":true,"hostedDomain":""}' 2>"$work/err" \
  || fail "google create: $(cat "$work/err")"
assert_eq "$(cat "$work/calls")" "GET /realms/alpha/identity-provider/instances/google
POST /realms/alpha/identity-provider/instances" "google create calls"
assert_eq "$(body '[.providerId, .enabled, .trustEmail, .config.clientId, .config.clientSecret, .config.defaultScope] | join(" ")')" \
  "google true true google-cid google-csec openid profile email" "google create body"
assert_eq "$(body '.config | has("hostedDomain")')" false "no hostedDomain when empty"
run_idp '{"alias":"google","providerId":"google","enabled":false,"trustEmail":false,"hostedDomain":"example.test"}' 2>"$work/err" \
  || fail "google disable: $(cat "$work/err")"
assert_eq "$(body '[.enabled, .trustEmail, .config.hostedDomain] | join(" ")')" "false false example.test" \
  "enabled/trustEmail false are applied, not defaulted back to true"
run_idp '{"providerId":"google"}' 2>"$work/err" || fail "google defaults: $(cat "$work/err")"
assert_eq "$(body '[.alias, .enabled, .trustEmail] | join(" ")')" "google true true" "alias, enabled and trustEmail default"
# Update: a PUT on the alias that keeps the server's top-level fields (internalId) and applies the chart's.
run_idp '{"alias":"google","providerId":"google","enabled":true,"trustEmail":true,"hostedDomain":""}' \
  '{"alias":"google","providerId":"google","internalId":"x1","enabled":false,"config":{"clientId":"old","clientSecret":"**********"}}' 2>"$work/err" \
  || fail "google update: $(cat "$work/err")"
assert_eq "$(tail -1 "$work/calls")" "PUT /realms/alpha/identity-provider/instances/google" "update is a PUT on the alias"
assert_eq "$(body '[.internalId, .enabled, .config.clientId, .config.clientSecret] | join(" ")')" "x1 true google-cid google-csec" "update applies the chart's fields"
# Fail closed without credentials.
if (unset GOOGLE_IDP_CLIENT_SECRET; run_idp '{"providerId":"google"}') 2>/dev/null; then fail "google without GOOGLE_IDP_CLIENT_SECRET must fail"; fi
[ ! -f "$work/body" ] || fail "nothing is written when credentials are missing"
if run_idp '{"providerId":"github"}' 2>/dev/null; then fail "an unsupported providerId must fail"; fi
unset GOOGLE_IDP_CLIENT_ID GOOGLE_IDP_CLIENT_SECRET

# Microsoft: Keycloak's built-in provider pinned to one Entra tenant (config.tenantId), Graph /me profile.
# Before it signs anyone in: e-mail locked to admins in the realm user profile, e-mail from the UPN.
TID=0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d
I=/realms/alpha/identity-provider/instances
export MICROSOFT_IDP_CLIENT_ID=ms-cid MICROSOFT_IDP_CLIENT_SECRET=ms-csec
run_idp "{\"alias\":\"microsoft\",\"providerId\":\"microsoft\",\"enabled\":true,\"trustEmail\":true,\"tenantId\":\"$TID\"}" 2>"$work/err" \
  || fail "microsoft create: $(cat "$work/err")"
assert_eq "$(cat "$work/calls")" "GET /realms/alpha/users/profile
PUT /realms/alpha/users/profile
GET $I/microsoft
POST $I
GET $I/microsoft
GET $I/microsoft/mappers
POST $I/microsoft/mappers
PUT $I/microsoft" "microsoft create: lock e-mail, create disabled, mapper, then enable"
assert_eq "$(body_of "POST $I" '.enabled')" false "a new microsoft IdP is created disabled"
assert_eq "$(body_of "PUT /realms/alpha/users/profile" '[.attributes[] | "\(.name):\(.permissions.edit | join("+"))"] | join(" ")')" \
  "username:admin+user email:admin firstName:admin+user" "only the e-mail is locked to admins"
assert_eq "$(body_of "PUT /realms/alpha/users/profile" '[(.attributes[] | select(.name == "email") | .permissions.view | join("+")), (.attributes[1].validations | keys[0]), .groups[0].name] | join(" ")')" \
  "admin+user email user-metadata" "the rest of the user profile is kept"
assert_eq "$(body_of "POST $I/microsoft/mappers" '.')" \
  "$(jq -n '{name:"email-from-upn",identityProviderAlias:"microsoft",identityProviderMapper:"microsoft-user-attribute-mapper",config:{syncMode:"IMPORT",jsonField:"userPrincipalName",userAttribute:"email"}}')" \
  "userPrincipalName e-mail mapper"
assert_eq "$(body '[.alias, .providerId, .enabled, .trustEmail, .firstBrokerLoginFlowAlias, .internalId] | join(" ")')" \
  "microsoft microsoft true true first broker login new" "microsoft enabled by the final PUT"
assert_eq "$(body '.config | [.clientId, .clientSecret, .tenantId, .defaultScope] | join(" ")')" \
  "ms-cid ms-csec $TID User.Read" "microsoft config: env credentials, tenant, Graph scope"
assert_eq "$(body '.config | keys | join(",")')" "clientId,clientSecret,defaultScope,tenantId" "no other config keys (no hostedDomain)"
# Update: existing IdP and mapper are PUT in place (the mapper by its id); disabled stays disabled.
STUB_MAPPERS='[{"id":"mp1","name":"email-from-upn","identityProviderAlias":"microsoft","identityProviderMapper":"microsoft-user-attribute-mapper","config":{"syncMode":"FORCE"}}]' \
run_idp "{\"alias\":\"microsoft\",\"providerId\":\"microsoft\",\"enabled\":false,\"trustEmail\":true,\"tenantId\":\"$TID\"}" \
  '{"alias":"microsoft","providerId":"microsoft","internalId":"m1","enabled":true,"config":{"tenantId":"stale"}}' 2>"$work/err" \
  || fail "microsoft update: $(cat "$work/err")"
assert_eq "$(grep -c '^POST' "$work/calls")" 0 "update creates nothing"
assert_eq "$(body_of "PUT $I/microsoft/mappers/mp1" '[.id, .config.syncMode, .config.jsonField] | join(" ")')" "mp1 IMPORT userPrincipalName" "mapper re-converged by id"
assert_eq "$(tail -1 "$work/calls")" "PUT $I/microsoft" "microsoft update call"
assert_eq "$(body '[.internalId, .enabled, .config.tenantId] | join(" ")')" "m1 false $TID" "microsoft update: disabled, tenant re-pinned"
# Fail closed: a failed mapper leaves the new IdP disabled; no e-mail attribute to lock stops before any IdP call.
if STUB_MAPPER_FAIL=1 run_idp "{\"providerId\":\"microsoft\",\"tenantId\":\"$TID\"}" 2>/dev/null; then fail "a failed mapper must fail"; fi
assert_eq "$(grep -c "^PUT $I" "$work/calls")" 0 "the IdP is never enabled without its mapper"
if STUB_PROFILE='{"attributes":[{"name":"username"}]}' run_idp "{\"providerId\":\"microsoft\",\"tenantId\":\"$TID\"}" 2>/dev/null; then
  fail "a user profile without email must fail"
fi
assert_eq "$(cat "$work/calls")" "GET /realms/alpha/users/profile" "nothing written when the e-mail cannot be locked"
# Fail closed: no tenant (or a multi-tenant alias), no credentials. Nothing reaches the API.
for spec in '{"providerId":"microsoft"}' '{"providerId":"microsoft","tenantId":""}' '{"providerId":"microsoft","tenantId":"common"}' \
            '{"providerId":"microsoft","tenantId":"organizations"}' '{"providerId":"microsoft","tenantId":"example.test"}'; do
  if run_idp "$spec" 2>/dev/null; then fail "microsoft must refuse $spec"; fi
  [ ! -s "$work/calls" ] || fail "no API call for $spec"
done
if (unset MICROSOFT_IDP_CLIENT_ID; run_idp "{\"providerId\":\"microsoft\",\"tenantId\":\"$TID\"}") 2>/dev/null; then
  fail "microsoft without MICROSOFT_IDP_CLIENT_ID must fail"
fi
[ ! -f "$work/body" ] || fail "nothing is written when microsoft credentials are missing"
unset MICROSOFT_IDP_CLIENT_ID MICROSOFT_IDP_CLIENT_SECRET

# Dedicated Entra app: credentials come from /idp/<credentialsSecret>/{clientId,clientSecret}.
# The shared env is not required, and an existing IdP is updated in place.
DED=keycloak-microsoft-idp-beta
mkdir -p "$work/idp/$DED"
printf '%s' 'dedicated-cid' > "$work/idp/$DED/clientId"
printf '%s' 'dedicated-csec' > "$work/idp/$DED/clientSecret"
DED_SPEC="{\"alias\":\"microsoft\",\"providerId\":\"microsoft\",\"enabled\":true,\"trustEmail\":true,\"tenantId\":\"$TID\",\"credentialsSecret\":\"$DED\"}"
run_idp "$DED_SPEC" 2>"$work/err" || fail "dedicated microsoft create: $(cat "$work/err")"
assert_eq "$(body '.config | [.clientId, .clientSecret, .tenantId, .defaultScope] | join(" ")')" \
  "dedicated-cid dedicated-csec $TID User.Read" "dedicated config comes from the mounted files"
export MICROSOFT_IDP_CLIENT_ID=env-cid MICROSOFT_IDP_CLIENT_SECRET=env-csec
run_idp "$DED_SPEC" 2>"$work/err" || fail "dedicated ignores env: $(cat "$work/err")"
assert_eq "$(body '.config.clientId + " " + .config.clientSecret')" "dedicated-cid dedicated-csec" \
  "dedicated credentials win over the shared env"
unset MICROSOFT_IDP_CLIENT_ID MICROSOFT_IDP_CLIENT_SECRET
STUB_MAPPERS='[{"id":"mp1","name":"email-from-upn","identityProviderAlias":"microsoft","identityProviderMapper":"microsoft-user-attribute-mapper","config":{"syncMode":"FORCE"}}]' \
run_idp "$DED_SPEC" \
  '{"alias":"microsoft","providerId":"microsoft","internalId":"m1","enabled":true,"config":{"clientId":"old","clientSecret":"old","tenantId":"stale"}}' 2>"$work/err" \
  || fail "dedicated update: $(cat "$work/err")"
assert_eq "$(grep -c '^POST' "$work/calls")" 0 "dedicated update creates nothing"
assert_eq "$(tail -1 "$work/calls")" "PUT $I/microsoft" "dedicated update is a PUT"
assert_eq "$(body '[.internalId, .enabled, .config.clientId, .config.clientSecret, .config.tenantId] | join(" ")')" \
  "m1 true dedicated-cid dedicated-csec $TID" "dedicated update replaces client credentials in place"
# Missing or empty files fail closed, before any Keycloak call, and name the file.
rm -rf "$work/idp"
if run_idp "$DED_SPEC" 2>"$work/err"; then fail "dedicated app without credential files must fail"; fi
grep -q 'missing or empty' "$work/err" || fail "missing dedicated credentials say missing or empty: $(cat "$work/err")"
grep -q 'clientId' "$work/err" || fail "the error names clientId: $(cat "$work/err")"
[ ! -s "$work/calls" ] || fail "no API call when dedicated credentials are missing"
mkdir -p "$work/idp/$DED"
printf '%s' 'dedicated-cid' > "$work/idp/$DED/clientId"
: > "$work/idp/$DED/clientSecret"
if run_idp "$DED_SPEC" 2>"$work/err"; then fail "empty clientSecret must fail"; fi
grep -q 'clientSecret is missing or empty' "$work/err" || fail "empty clientSecret is named: $(cat "$work/err")"
[ ! -s "$work/calls" ] || fail "no API call when a dedicated credential file is empty"
printf '\n' > "$work/idp/$DED/clientSecret"
if run_idp "$DED_SPEC" 2>"$work/err"; then fail "newline-only clientSecret must fail"; fi
grep -q 'clientSecret is missing or empty' "$work/err" || fail "newline-only clientSecret is empty: $(cat "$work/err")"
if run_idp "{\"providerId\":\"microsoft\",\"tenantId\":\"$TID\",\"credentialsSecret\":\"../secret\"}" 2>"$work/err"; then
  fail "a credentialsSecret that is not a secret name must fail"
fi
[ ! -s "$work/calls" ] || fail "no API call for a bad credentialsSecret"

pass
