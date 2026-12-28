#!/usr/bin/env bash
# Hub-realm anonymous dynamic client registration: realms.json, render guards,
# and the bootstrap functions against a stub Keycloak admin API.
# Open: public PKCE policy, redirect allowlist, consent kept, mapper lockdown,
# non-redirect URI fields rejected, full scope kept.
# Locked (enabled false): Trusted Hosts empty, consent kept, client policy gone,
# protocol-mapper lockdown kept.
# Managed clients have the audience scope detached. Tenant clients do not.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

render > "$work/default.yaml"
python3 - "$work/default.yaml" "$work" <<'PY'
import sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d.get("kind") == "ConfigMap" and "bootstrap.sh" in d.get("data", {}):
        open(sys.argv[2] + "/bootstrap.sh", "w").write(d["data"]["bootstrap.sh"])
        open(sys.argv[2] + "/realms.json", "w").write(d["data"]["realms.json"])
        break
else:
    raise SystemExit("bootstrap ConfigMap not found")
PY

assert_eq "$(jq -cS '.hubRealm.dynamicClientRegistration | {allowedScopes, audienceClientId, enabled, maxClients, scopeName, trustedHosts}' "$work/realms.json")" \
  '{"allowedScopes":["openid","profile","email","offline_access","groups","axle-mcp"],"audienceClientId":"mcp-axle","enabled":true,"maxClients":200,"scopeName":"axle-mcp","trustedHosts":["claude.ai","claude.com","localhost","127.0.0.1"]}' \
  "default dynamic client registration"
assert_eq "$(jq -r '.hubRealm.dynamicClientRegistration.redirectPatterns[0]' "$work/realms.json")" \
  '^https://claude\.ai/api/mcp/auth_callback$' "claude.ai redirect pattern"
assert_eq "$(jq -r '.hubRealm.dynamicClientRegistration.redirectPatterns[2]' "$work/realms.json")" \
  '^http://localhost(:[0-9]{1,5})?(/.*)?$' "loopback redirect pattern"
# The pattern is what Keycloak's secure-client-uris-pattern executor matches
# (Java Matcher.matches). Python fullmatch is the same for these expressions.
python3 - "$work/realms.json" <<'PY' || fail "redirect pattern bypass"
import json, re, sys
patterns = [re.compile(p) for p in json.load(open(sys.argv[1]))["hubRealm"]["dynamicClientRegistration"]["redirectPatterns"]]
def allows(uri):
    return any(p.fullmatch(uri) for p in patterns)
accept = [
    "https://claude.ai/api/mcp/auth_callback",
    "https://claude.com/api/mcp/auth_callback",
    "http://localhost/callback",
    "http://localhost:3456/callback",
    "http://127.0.0.1/callback",
    "http://127.0.0.1:8765/cb",
]
reject = [
    "https://evil.claude.ai/api/mcp/auth_callback",
    "https://claude.ai.evil.com/api/mcp/auth_callback",
    "https://claude.ai/api/mcp/auth_callback/extra",
    "https://claude.ai/api/mcp/auth_callback?next=https://evil.example",
    "https://user:pass@claude.ai/api/mcp/auth_callback",
    "https://claude.ai@evil.example/api/mcp/auth_callback",
    "https://evil.example@claude.ai/api/mcp/auth_callback",
    "http://claude.ai/api/mcp/auth_callback",
    "https://claude.ai:443/api/mcp/auth_callback",
    "http://localhost.evil.com/callback",
    "http://127.0.0.1.evil.com/callback",
    "http://127.0.0.1@evil.example/callback",
    "http://evil.example@127.0.0.1/callback",
    "http://127.0.0.1%2eevil.com/callback",
    "https://127.0.0.1/callback",
    "http://[::1]/callback",
    "http://[::ffff:127.0.0.1]/callback",
    "http://127.0.0.1\\@evil.example/callback",
    "http://2130706433/callback",
    "http://127.0.0.1:80#@evil.example",
    "https://Claude.ai/api/mcp/auth_callback",
]
bad = [u for u in accept if not allows(u)] + [u for u in reject if allows(u)]
if bad:
    raise SystemExit("redirect pattern mismatch: " + ", ".join(bad))
print("redirect patterns accept the Claude callbacks and loopback, and reject host tricks")
PY
# Tenant realms do not carry the policy. The hub section does, and passes the
# scope id through so managed clients can detach it.
main=$(sed -n '/^HUB=/,$p' "$work/bootstrap.sh")
# shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
grep -q 'ensure_dynamic_client_registration "\$HUB"' <<<"$main" || fail "hub section does not open dynamic registration"
# shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
grep -q 'ensure_client "\$HUB" "\$c" "\$SCOPE" "\$DCR_SCOPE"' <<<"$main" || fail "hub clients are not asked to detach the audience scope"
# shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
grep -q 'ensure_client "\$name" "\$c" "\$TSCOPE"' <<<"$main" || fail "tenant client loop missing"
# shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
grep -q 'ensure_client "\$name".*DCR' <<<"$main" && fail "tenant clients must not take the dynamic audience scope"
grep -q 'ByAuthenticatedUser' "$work/bootstrap.sh" && fail "the client policy must not name ByAuthenticatedUser"
grep -q 'secure-client-uris-pattern' "$work/bootstrap.sh" || fail "redirect pattern executor missing"
grep -q 'registrationAllowed.:false' "$work/bootstrap.sh" || fail "user self-registration must stay closed"

render --set keycloak.realmBootstrap.hubRealm.dynamicClientRegistration.enabled=false > "$work/off.yaml"
python3 - "$work/off.yaml" <<'PY' || fail "enabled false"
import sys, yaml, json
cm = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d.get("kind") == "ConfigMap" and "realms.json" in d.get("data", {}))
dcr = json.loads(cm["data"]["realms.json"])["hubRealm"]["dynamicClientRegistration"]
assert dcr["enabled"] is False and dcr["trustedHosts"] == ["claude.ai", "claude.com", "localhost", "127.0.0.1"], dcr
print("enabled false keeps the allowlist in realms.json for the next open")
PY

cat > "$work/wild.yaml" <<'YAML'
keycloak:
  realmBootstrap:
    hubRealm:
      dynamicClientRegistration:
        trustedHosts:
          - "*.claude.ai"
YAML
cat > "$work/open-pattern.yaml" <<'YAML'
keycloak:
  realmBootstrap:
    hubRealm:
      dynamicClientRegistration:
        redirectPatterns:
          - 'https://evil.example/callback'
YAML
for skip in "" --skip-schema-validation; do
  # shellcheck disable=SC2086
  err=$(render $skip -f "$work/wild.yaml" 2>&1 >/dev/null || true)
  [ -n "$err" ] || fail "a wildcard trusted host must fail ($skip)"
  grep -q 'trustedHosts' <<<"$err" || fail "the wildcard error names trustedHosts ($skip): $err"
  # shellcheck disable=SC2086
  err=$(render $skip -f "$work/open-pattern.yaml" 2>&1 >/dev/null || true)
  [ -n "$err" ] || fail "an unanchored redirect pattern must fail ($skip)"
  grep -q 'redirectPatterns' <<<"$err" || fail "the pattern error names redirectPatterns ($skip): $err"
done

for fn in dcr_upsert_component dcr_trusted_hosts dcr_registration_policies dcr_client_policies dcr_discovery_scopes dcr_default_optional_scopes ensure_dynamic_client_registration ensure_client; do
  sed -n "/^$fn() {\$/,/^}\$/p" "$work/bootstrap.sh" >> "$work/fns.sh"
  grep -q "^$fn() {\$" "$work/fns.sh" || fail "$fn not found in bootstrap.sh"
done

reset_state() {
  mkdir -p "$work/state"
  : > "$work/calls"
  rm -f "$work"/body.*
  printf '%s\n' '[
    {"id":"scope-groups","name":"groups","attributes":{"include.in.token.scope":"true"},"protocolMappers":[]},
    {"id":"scope-profile","name":"profile","attributes":{"include.in.token.scope":"true"},"protocolMappers":[]},
    {"id":"scope-email","name":"email","attributes":{"include.in.token.scope":"true"},"protocolMappers":[]}
  ]' > "$work/state/scopes"
  printf '%s\n' '[
    {"id":"c-trusted","name":"Trusted Hosts","providerId":"trusted-hosts","subType":"anonymous","config":{"trusted-hosts":[],"host-sending-registration-request-must-match":["true"],"client-uris-must-match":["true"]}},
    {"id":"c-trusted-auth","name":"Trusted Hosts","providerId":"trusted-hosts","subType":"authenticated","config":{"trusted-hosts":["keep.example"]}},
    {"id":"c-consent","name":"Consent Required","providerId":"consent-required","subType":"anonymous","config":{}},
    {"id":"c-scope","name":"Full Scope Disabled","providerId":"scope","subType":"anonymous","config":{}},
    {"id":"c-max","name":"Max Clients Limit","providerId":"max-clients","subType":"anonymous","config":{"max-clients":["200"]}},
    {"id":"c-allowed","name":"Allowed Client Scopes","providerId":"allowed-client-templates","subType":"anonymous","config":{"allowed-client-scopes":[],"allow-default-scopes":["true"]}},
    {"id":"c-mappers-auth","name":"Allowed Protocol Mapper Types","providerId":"allowed-protocol-mappers","subType":"authenticated","config":{"allowed-protocol-mapper-types":["oidc-usermodel-attribute-mapper"]}}
  ]' > "$work/state/components"
  printf '%s\n' '{"profiles":[{"name":"keep-me","executors":[]}],"globalProfiles":[{"name":"global"}]}' > "$work/state/profiles"
  printf '%s\n' '{"policies":[{"name":"keep-me","enabled":true}],"globalPolicies":[{"name":"global"}]}' > "$work/state/policies"
  printf '%s\n' '[]' > "$work/state/clients"
  : > "$work/state/defaults"
  : > "$work/state/defaults-removed"
  printf '%s\n' '[
    {"id":"scope-offline","name":"offline_access","protocol":"openid-connect"},
    {"id":"scope-address","name":"address","protocol":"openid-connect"},
    {"id":"scope-phone","name":"phone","protocol":"openid-connect"},
    {"id":"scope-mpjwt","name":"microprofile-jwt","protocol":"openid-connect"},
    {"id":"scope-org","name":"organization","protocol":"openid-connect"},
    {"id":"scope-saml-opt","name":"saml_extra","protocol":"saml"}
  ]' > "$work/state/optional"
}

run_fn() {
  (
    WORK="$work/api"; mkdir -p "$WORK"
    export TARGET_NAMESPACE=platform
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    log() { printf '%s\n' "$*" >> "$work/log"; }
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    fail() { printf 'fail: %s\n' "$*" >&2; exit 1; }
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    login() { :; }
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    expect() { [[ "$1" =~ ^($2)$ ]] || fail "$3: HTTP $1"; }
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    api() {
      printf '%s %s\n' "$1" "$2" >> "$work/calls"
      local n m=$1 p=$2 body=${3:-} sid
      n=$(wc -l < "$work/calls")
      [ -z "$body" ] || printf '%s' "$body" > "$work/body.$n"
      case "$m $p" in
        "GET /realms/hub") printf '%s\n' '{"id":"realm-1","realm":"hub"}' > "$WORK/out"; echo 200 ;;
        "GET /realms/hub/client-scopes") cp "$work/state/scopes" "$WORK/out"; echo 200 ;;
        "POST /realms/hub/client-scopes")
          jq -c --argjson b "$body" '. + [($b + {id:"scope-axle-mcp"})]' "$work/state/scopes" > "$work/state/x" && mv "$work/state/x" "$work/state/scopes"
          echo 201 ;;
        "PUT /realms/hub/client-scopes/"*)
          sid=${p#/realms/hub/client-scopes/}
          jq -c --arg id "$sid" --argjson b "$body" 'map(if .id==$id then $b else . end)' "$work/state/scopes" > "$work/state/x" && mv "$work/state/x" "$work/state/scopes"
          echo 204 ;;
        "GET /realms/hub/client-scopes/"*/protocol-mappers/models)
          sid=${p#/realms/hub/client-scopes/}; sid=${sid%/protocol-mappers/models}
          jq -c --arg id "$sid" '.[] | select(.id==$id) | .protocolMappers // []' "$work/state/scopes" > "$WORK/out"
          echo 200 ;;
        "POST /realms/hub/client-scopes/"*/protocol-mappers/models)
          sid=${p#/realms/hub/client-scopes/}; sid=${sid%/protocol-mappers/models}
          jq -c --arg id "$sid" --argjson b "$body" 'map(if .id==$id then .protocolMappers += [$b] else . end)' "$work/state/scopes" > "$work/state/x" && mv "$work/state/x" "$work/state/scopes"
          echo 201 ;;
        "PUT /realms/hub/default-default-client-scopes/"*) printf '%s\n' "$p" >> "$work/state/defaults"; echo 204 ;;
        "DELETE /realms/hub/default-default-client-scopes/"*) printf '%s\n' "$p" >> "$work/state/defaults-removed"; echo 204 ;;
        "GET /realms/hub/default-optional-client-scopes") cp "$work/state/optional" "$WORK/out"; echo 200 ;;
        "DELETE /realms/hub/default-optional-client-scopes/"*)
          sid=${p#/realms/hub/default-optional-client-scopes/}
          jq -c --arg id "$sid" 'map(select(.id != $id))' "$work/state/optional" > "$work/state/x" && mv "$work/state/x" "$work/state/optional"
          echo 204 ;;
        "GET /realms/hub/components?"*) cp "$work/state/components" "$WORK/out"; echo 200 ;;
        "PUT /realms/hub/components/"*)
          sid=${p#/realms/hub/components/}
          jq -c --arg id "$sid" --argjson b "$body" 'map(if .id==$id then . + {config:$b.config, name:$b.name} else . end)' "$work/state/components" > "$work/state/x" && mv "$work/state/x" "$work/state/components"
          echo 204 ;;
        "POST /realms/hub/components")
          jq -c --arg id "c-new-$n" --argjson b "$body" '. + [($b + {id:$id})]' "$work/state/components" > "$work/state/x" && mv "$work/state/x" "$work/state/components"
          echo 201 ;;
        "DELETE /realms/hub/components/"*)
          sid=${p#/realms/hub/components/}
          jq -c --arg id "$sid" 'map(select(.id != $id))' "$work/state/components" > "$work/state/x" && mv "$work/state/x" "$work/state/components"
          echo 204 ;;
        "GET /realms/hub/client-policies/profiles") cp "$work/state/profiles" "$WORK/out"; echo 200 ;;
        "PUT /realms/hub/client-policies/profiles") printf '%s' "$body" > "$work/state/profiles"; echo 204 ;;
        "GET /realms/hub/client-policies/policies") cp "$work/state/policies" "$WORK/out"; echo 200 ;;
        "PUT /realms/hub/client-policies/policies") printf '%s' "$body" > "$work/state/policies"; echo 204 ;;
        "GET /realms/hub/clients?clientId="*) cp "$work/state/clients" "$WORK/out"; echo 200 ;;
        "POST /realms/hub/clients") printf '%s\n' '[{"id":"client-1"}]' > "$work/state/clients"; echo 201 ;;
        "PUT /realms/hub/clients/client-1/default-client-scopes/"*) echo 204 ;;
        "DELETE /realms/hub/clients/client-1/default-client-scopes/"*) echo 204 ;;
        "PUT /realms/hub/clients/client-1/optional-client-scopes/"*) echo 204 ;;
        "PUT /realms/hub/clients/client-1") echo 204 ;;
        *) printf 'stub: unexpected %s %s\n' "$m" "$p" >&2; echo 500 ;;
      esac
    }
    # shellcheck disable=SC1091
    source "$work/fns.sh"
    "$@"
  )
}

body_of() {
  local n
  n=$(grep -n -x -F "$1" "$work/calls" | tail -1 | cut -d: -f1)
  [ -n "$n" ] || fail "no call $1"
  jq -r "$2" "$work/body.$n"
}

SPEC=$(jq -c .hubRealm.dynamicClientRegistration "$work/realms.json")

# Locked first, on a realm that has never had the scope.
reset_state
id=$(run_fn ensure_dynamic_client_registration hub "$(jq -c '.enabled=false' <<<"$SPEC")" 2>"$work/err") \
  || fail "locked registration: $(cat "$work/err")"
assert_eq "$id" "" "locked registration prints no scope id when the scope does not exist"
assert_eq "$(grep -c '^POST /realms/hub/client-scopes$' "$work/calls")" 0 "locked registration does not create the scope"
assert_eq "$(jq -cS '.[] | select(.id=="c-trusted") | .config' "$work/state/components")" \
  '{"client-uris-must-match":["true"],"host-sending-registration-request-must-match":["true"],"trusted-hosts":[]}' \
  "locked Trusted Hosts"
assert_eq "$(jq -r '.[] | select(.providerId=="consent-required" and .subType=="anonymous") | .id' "$work/state/components")" \
  "c-consent" "locked registration keeps Consent Required"
assert_eq "$(jq -c '.[] | select(.providerId=="allowed-protocol-mappers" and .subType=="anonymous") | .config' "$work/state/components")" \
  '{"allowed-protocol-mapper-types":["axle-dcr-no-protocol-mappers"]}' \
  "locked registration still denies anonymous protocol mappers"
assert_eq "$(jq -c '.[] | select(.id=="c-mappers-auth") | .config' "$work/state/components")" \
  '{"allowed-protocol-mapper-types":["oidc-usermodel-attribute-mapper"]}' \
  "authenticated protocol-mapper allowlist is not rewritten"
assert_eq "$(jq -c '.[] | select(.id=="c-trusted-auth") | .config["trusted-hosts"]' "$work/state/components")" \
  '["keep.example"]' "authenticated Trusted Hosts is not rewritten"
assert_eq "$(jq -c '.profiles | map(.name)' "$work/state/profiles")" '["keep-me"]' "locked registration adds no client profile"
assert_eq "$(jq 'has("globalProfiles")' "$work/state/profiles")" false "profiles PUT drops globalProfiles"

# Open. Consent stays, the scope and the client policy arrive, full scope stays.
reset_state
id=$(run_fn ensure_dynamic_client_registration hub "$SPEC" 2>"$work/err") \
  || fail "open registration: $(cat "$work/err")"
assert_eq "$id" "scope-axle-mcp" "open registration prints the audience scope id"
assert_eq "$(grep -c '^PUT /realms/hub/client-scopes/' "$work/calls")" 0 "a new audience scope does not need an attribute rewrite"
assert_eq "$(grep -c '^POST /realms/hub/client-scopes/.*/protocol-mappers/models$' "$work/calls")" 0 "the audience mapper is created with the scope"
assert_eq "$(jq -r '.[] | select(.name=="axle-mcp") | .attributes["include.in.token.scope"]' "$work/state/scopes")" \
  "true" "audience scope survives token-response scope caching and refresh"
assert_eq "$(jq -r '.[] | select(.name=="axle-mcp") | .attributes["display.on.consent.screen"]' "$work/state/scopes")" \
  "true" "audience scope is shown on the consent screen"
assert_eq "$(jq -r '.[] | select(.name=="axle-mcp") | .attributes["consent.screen.text"]' "$work/state/scopes")" \
  "Axle MCP. The application name on this screen is chosen by whoever registered the client." \
  "consent text says the client name is registrant-supplied"
assert_eq "$(jq -r '.[] | select(.name=="axle-mcp") | .protocolMappers[0].config["included.client.audience"]' "$work/state/scopes")" \
  "mcp-axle" "audience mapper targets the exchange client"
assert_eq "$(cat "$work/state/defaults")" "/realms/hub/default-default-client-scopes/scope-axle-mcp" "scope is a realm default"
assert_eq "$(jq -cS '.[] | select(.id=="c-trusted") | .config' "$work/state/components")" \
  '{"client-uris-must-match":["true"],"host-sending-registration-request-must-match":["false"],"trusted-hosts":["claude.ai","claude.com","localhost","127.0.0.1"]}' \
  "open Trusted Hosts"
assert_eq "$(grep -c '^DELETE /realms/hub/components/' "$work/calls" || true)" 0 "open registration does not delete a policy"
assert_eq "$(jq -r '.[] | select(.providerId=="consent-required" and .subType=="anonymous") | .id' "$work/state/components")" \
  "c-consent" "open registration keeps Consent Required"
assert_eq "$(jq -c '.[] | select(.providerId=="allowed-protocol-mappers" and .subType=="anonymous") | .config' "$work/state/components")" \
  '{"allowed-protocol-mapper-types":["axle-dcr-no-protocol-mappers"]}' \
  "anonymous clients cannot register a protocol mapper"
assert_eq "$(jq -r '.[] | select(.providerId=="scope" and .subType=="anonymous") | .id' "$work/state/components")" \
  "c-scope" "Full Scope Disabled stays"
assert_eq "$(jq -c '.[] | select(.id=="c-max") | .config' "$work/state/components")" \
  '{"max-clients":["200"]}' "max clients cap"
assert_eq "$(jq -cS '.[] | select(.id=="c-allowed") | .config' "$work/state/components")" \
  '{"allow-default-scopes":["false"],"allowed-client-scopes":["openid","profile","email","offline_access","groups","axle-mcp","basic"]}' \
  "allowed scopes are the values list plus basic"
assert_eq "$(jq -c '.profiles | map(.name)' "$work/state/profiles")" '["keep-me","axle-mcp-dcr"]' "client profile merged"
assert_eq "$(jq -c '.profiles[] | select(.name=="axle-mcp-dcr") | .executors | map(.executor)' "$work/state/profiles")" \
  '["secure-client-authenticator","pkce-enforcer","reject-implicit-grant","reject-ropc-grant","full-scope-disabled","consent-required","secure-client-uris-pattern","secure-client-uris-pattern"]' \
  "client profile executors"
assert_eq "$(jq -r '.profiles[] | select(.name=="axle-mcp-dcr") | .executors[] | select(.executor=="consent-required") | .configuration["auto-configure"]' "$work/state/profiles")" \
  "true" "consent is forced on at registration"
assert_eq "$(jq -c '.profiles[] | select(.name=="axle-mcp-dcr") | .executors[] | select(.executor=="secure-client-authenticator") | .configuration' "$work/state/profiles")" \
  '{"allowed-client-authenticators":["none"]}' "only the public authenticator"
assert_eq "$(jq -r '.profiles[] | select(.name=="axle-mcp-dcr") | .executors[] | select(.executor=="pkce-enforcer") | .configuration["auto-configure"]' "$work/state/profiles")" \
  "true" "PKCE auto-configure is a JSON boolean"
assert_eq "$(jq -c '[.profiles[] | select(.name=="axle-mcp-dcr") | .executors[] | select(.executor=="secure-client-uris-pattern") | .configuration["client-uri-fields"]] | .[0]' "$work/state/profiles")" \
  '["redirectUris"]' "redirect pattern check is redirect URIs only"
assert_eq "$(jq -r '[.profiles[] | select(.name=="axle-mcp-dcr") | .executors[] | select(.executor=="secure-client-uris-pattern") | .configuration["allowed-patterns"][0]] | .[0]' "$work/state/profiles")" \
  '^https://claude\.ai/api/mcp/auth_callback$' "profile carries the claude.ai pattern"
assert_eq "$(jq -c '[.profiles[] | select(.name=="axle-mcp-dcr") | .executors[] | select(.executor=="secure-client-uris-pattern") | .configuration["allowed-patterns"][0]] | .[1]' "$work/state/profiles")" \
  '"^$"' "non-redirect URI fields match only the empty string"
assert_eq "$(jq -c '[.profiles[] | select(.name=="axle-mcp-dcr") | .executors[] | select(.executor=="secure-client-uris-pattern") | .configuration["client-uri-fields"]] | .[1]' "$work/state/profiles")" \
  '["rootUrl","adminUrl","baseUrl","webOrigins","jwksUri","requestUris","backchannelLogoutUrl","postLogoutRedirectUris","cibaClientNotificationEndpoint","logoUri","policyUri","tosUri","sectorIdentifierUri","frontchannel.logout.url"]' \
  "jwks, logo, sector identifier, front-channel logout and the other URI fields are rejected when set"
assert_eq "$(jq -c '.policies[] | select(.name=="axle-mcp-dcr") | .conditions[0].configuration["update-client-source"]' "$work/state/policies")" \
  '["ByAnonymous","ByRegistrationAccessToken"]' "policy applies to anonymous registration only"
assert_eq "$(jq -r '.[] | select(.id=="c-trusted-auth") | .config["trusted-hosts"][0]' "$work/state/components")" \
  "keep.example" "authenticated policy still untouched"

# A second open run does not create another scope or look for consent to delete.
: > "$work/calls"
id=$(run_fn ensure_dynamic_client_registration hub "$SPEC" 2>"$work/err") \
  || fail "second open run: $(cat "$work/err")"
assert_eq "$id" "scope-axle-mcp" "second run finds the same scope"
assert_eq "$(grep -c '^POST /realms/hub/client-scopes$' "$work/calls")" 0 "second run does not create the scope"
assert_eq "$(grep -c '^DELETE /realms/hub/components/' "$work/calls")" 0 "second run does not delete consent again"
assert_eq "$(jq -r '[.profiles[] | select(.name=="axle-mcp-dcr")] | length' "$work/state/profiles")" 1 "profile is replaced, not duplicated"

# Upgrade an existing hidden audience scope. Keep unrelated attributes and the
# mapper while making the scope visible to clients that cache token responses.
jq 'map(if .name=="axle-mcp" then .attributes["include.in.token.scope"]="false" | .attributes["keep-me"]="yes" else . end)' "$work/state/scopes" > "$work/state/x"
mv "$work/state/x" "$work/state/scopes"
: > "$work/calls"
run_fn ensure_dynamic_client_registration hub "$SPEC" >/dev/null 2>"$work/err" \
  || fail "upgrade hidden audience scope: $(cat "$work/err")"
assert_eq "$(jq -r '.[] | select(.name=="axle-mcp") | .attributes["include.in.token.scope"]' "$work/state/scopes")" \
  "true" "existing audience scope becomes visible in token responses"
assert_eq "$(jq -r '.[] | select(.name=="axle-mcp") | .attributes["keep-me"]' "$work/state/scopes")" \
  "yes" "unrelated scope attributes survive upgrade"
assert_eq "$(grep -c '^PUT /realms/hub/client-scopes/' "$work/calls")" 1 "existing hidden scope is rewritten once"
: > "$work/calls"
run_fn ensure_dynamic_client_registration hub "$SPEC" >/dev/null 2>"$work/err" \
  || fail "repeat scope upgrade: $(cat "$work/err")"
assert_eq "$(grep -c '^PUT /realms/hub/client-scopes/' "$work/calls" || true)" 0 "scope upgrade is idempotent"

# Locking again restores consent, drops the policy, and takes the scope off the realm defaults.
: > "$work/calls"
id=$(run_fn ensure_dynamic_client_registration hub "$(jq -c '.enabled=false' <<<"$SPEC")" 2>"$work/err") \
  || fail "lock after open: $(cat "$work/err")"
assert_eq "$id" "scope-axle-mcp" "the scope object is kept when registration is locked"
assert_eq "$(cat "$work/state/defaults-removed")" "/realms/hub/default-default-client-scopes/scope-axle-mcp" "scope leaves the realm defaults"
assert_eq "$(jq -r '.[] | select(.name=="axle-mcp") | .id' "$work/state/scopes")" "scope-axle-mcp" "scope object is not deleted"
assert_eq "$(jq -c '.[] | select(.id=="c-trusted") | .config["trusted-hosts"]' "$work/state/components")" '[]' "Trusted Hosts emptied"
assert_eq "$(jq -r '.[] | select(.id=="c-trusted") | .config["host-sending-registration-request-must-match"][0]' "$work/state/components")" \
  "true" "request-host check back on"
assert_eq "$(jq -r '.[] | select(.providerId=="consent-required" and .subType=="anonymous") | .providerId' "$work/state/components")" \
  "consent-required" "Consent Required recreated"
assert_eq "$(jq -c '.profiles | map(.name)' "$work/state/profiles")" '["keep-me"]' "client profile removed"
assert_eq "$(jq -c '.policies | map(.name)' "$work/state/policies")" '["keep-me"]' "client policy removed"
assert_eq "$(jq -cS '.[] | select(.id=="c-allowed") | .config' "$work/state/components")" \
  '{"allow-default-scopes":["true"],"allowed-client-scopes":[]}' "allowed scopes restored"

# Keycloak 26 gives a registration that names any scope the default scope
# basic, and the policy checks it. An override that leaves basic out still
# gets it; one that lists it does not get it twice.
reset_state
run_fn dcr_registration_policies hub realm-1 true 200 '{"allowedScopes":["axle-mcp"]}' 2>"$work/err" \
  || fail "allowed scopes override: $(cat "$work/err")"
assert_eq "$(jq -c '.[] | select(.id=="c-allowed") | .config["allowed-client-scopes"]' "$work/state/components")" \
  '["axle-mcp","basic"]' "basic is added to an override"
reset_state
run_fn dcr_registration_policies hub realm-1 true 200 '{"allowedScopes":["basic","axle-mcp"]}' 2>"$work/err" \
  || fail "allowed scopes with basic: $(cat "$work/err")"
assert_eq "$(jq -c '.[] | select(.id=="c-allowed") | .config["allowed-client-scopes"]' "$work/state/components")" \
  '["basic","axle-mcp"]' "basic is not duplicated"

# Discovery lists only scopes a registration may name. Codex registers with
# every scopes_supported value; a listed scope outside allowedScopes made the
# Allowed Client Scopes policy refuse it. Only the metadata attribute changes.
reset_state
jq -c '. + [
  {"id":"scope-address","name":"address","protocol":"openid-connect","attributes":{"include.in.token.scope":"true","consent.screen.text":"${addressScopeConsentText}","display.on.consent.screen":"true"}},
  {"id":"scope-acr","name":"acr","protocol":"openid-connect","attributes":{"include.in.token.scope":"false","display.on.consent.screen":"false"}},
  {"id":"scope-hidden","name":"phone","protocol":"openid-connect","attributes":{"include.in.openid.provider.metadata":"false"}},
  {"id":"scope-basic","name":"basic","protocol":"openid-connect","attributes":{}},
  {"id":"scope-kc-admin","name":"kc-admin-api","protocol":"openid-connect","attributes":{}},
  {"id":"scope-offline","name":"offline_access","protocol":"openid-connect","attributes":{}},
  {"id":"scope-saml","name":"role_list","protocol":"saml","attributes":{}}
]' "$work/state/scopes" > "$work/state/x" && mv "$work/state/x" "$work/state/scopes"
run_fn dcr_discovery_scopes hub "$SPEC" 2>"$work/err" || fail "discovery scopes: $(cat "$work/err")"
assert_eq "$(grep '^PUT /realms/hub/client-scopes/' "$work/calls" | sort | paste -sd' ' -)" \
  "PUT /realms/hub/client-scopes/scope-acr PUT /realms/hub/client-scopes/scope-address PUT /realms/hub/client-scopes/scope-kc-admin" \
  "only OIDC scopes outside allowedScopes and basic are rewritten, once"
# shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
assert_eq "$(jq -cS '.[] | select(.id=="scope-address") | .attributes' "$work/state/scopes")" \
  '{"consent.screen.text":"${addressScopeConsentText}","display.on.consent.screen":"true","include.in.openid.provider.metadata":"false","include.in.token.scope":"true"}' \
  "address keeps its attributes and leaves discovery"
assert_eq "$(jq -r '[.[] | select((.attributes["include.in.openid.provider.metadata"] // "true") == "true") | .name] | sort | join(" ")' "$work/state/scopes")" \
  "basic email groups offline_access profile role_list" "allowed scopes and SAML scopes stay in discovery"
: > "$work/calls"
run_fn dcr_discovery_scopes hub "$SPEC" 2>"$work/err" || fail "second discovery run: $(cat "$work/err")"
assert_eq "$(grep -c '^PUT /realms/hub/client-scopes/' "$work/calls" || true)" 0 "a second run rewrites nothing"

# A no-scope registration gets the realm default optional scopes, which the
# Allowed Client Scopes policy does not check. Open registration takes the
# ones allowedScopes does not name off the realm defaults (clients only).
reset_state
run_fn dcr_default_optional_scopes hub "$SPEC" 2>"$work/err" || fail "default optional scopes: $(cat "$work/err")"
assert_eq "$(jq -r 'map(.name) | join(" ")' "$work/state/optional")" "offline_access saml_extra" \
  "realm default optional keeps allowed and SAML scopes only"
grep -q '^DELETE /realms/hub/clients/' "$work/calls" && fail "existing clients' optional scopes must not be touched"
: > "$work/calls"
run_fn ensure_dynamic_client_registration hub "$(jq -c '.enabled=false' <<<"$SPEC")" >/dev/null 2>"$work/err" || fail "locked run: $(cat "$work/err")"
assert_eq "$(grep -c 'default-optional-client-scopes' "$work/calls" || true)" 0 "locked registration leaves realm default optional scopes alone"

# A managed public client loses the audience scope. A call without the id does not.
reset_state
SPEC_CLIENT='{"clientId":"cursor","publicClient":true,"pkceMethod":"S256","redirectUris":["http://localhost:8787/callback"],"audiences":["mcp-axle"]}'
run_fn ensure_client hub "$SPEC_CLIENT" scope-groups scope-axle-mcp 2>"$work/err" \
  || fail "ensure_client detach: $(cat "$work/err")"
assert_eq "$(body_of "POST /realms/hub/clients" '.publicClient, .attributes["pkce.code.challenge.method"]' | paste -sd' ')" \
  "true S256" "managed public client stays public PKCE"
grep -q 'DELETE /realms/hub/clients/client-1/default-client-scopes/scope-axle-mcp' "$work/calls" \
  || fail "managed client did not detach the audience scope"
grep -q 'PUT /realms/hub/clients/client-1/optional-client-scopes/scope-axle-mcp' "$work/calls" \
  || fail "managed client did not attach the audience scope as optional"
: > "$work/calls"
run_fn ensure_client hub "$SPEC_CLIENT" scope-groups "" 2>"$work/err" \
  || fail "ensure_client without detach: $(cat "$work/err")"
grep -q 'DELETE /realms/hub/clients/' "$work/calls" && fail "an empty detach id must not delete a scope"
grep -q '^PUT /realms/hub/clients/client-1$' "$work/calls" || fail "existing client is updated"

pass
