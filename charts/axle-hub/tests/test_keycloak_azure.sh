#!/usr/bin/env bash
# Keycloak on Azure (plan unit A9). On cloud.provider=azure the hub renders the Keycloak database CA ConfigMap
# (keycloak.database.sslCa), a cert-manager Certificate for the public hostname (keycloak.tls, the in-cluster TLS
# back-channel behind split-horizon DNS), and Keycloak ingress on the https port from every namespace admitted to the
# shared edge; hub chat reaches the Keycloak pods instead of keycloakCidrs. The hub realm takes an Entra broker:
# dedicatedApp on the shared credentials, firstBrokerLogin auto-create, and groupClaim (an OpenID Connect broker on
# the tenant's v2.0 endpoints with an Advanced Claim to Group mapper). OIDC clients keep their public issuer URL: the
# Control API issuers and JWKS URLs render the same on gcp and azure. The gcp render has none of it.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v jq >/dev/null || { echo "SKIP: jq not installed"; exit 0; }
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
printf -- '-----BEGIN CERTIFICATE-----\nMIIBsampleNotARealCertificate\n-----END CERTIFICATE-----\n' > "$work/ca.pem"
TID=0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d
GID=5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b
FQDN=psql-ax1-platform-0a1b2c3d.postgres.database.azure.com
common=(--set chat.enabled=true --set chat.restore.fromObject=gs://example-bucket/chat.sql.gz --set chat.hooks.serviceAccountName=gateway
  --set chat.hooks.image=registry.example.com/axle/module-tools@sha256:1111111111111111111111111111111111111111111111111111111111111111
  --set 'chat.network.keycloakCidrs={198.51.100.7/32}'
  --set controlApi.enabled=true --set 'controlApi.tenants[0].slug=alpha'
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
  --set controlApi.operator.enabled=true --set 'controlApi.operator.realms[0].binding=hub' --set 'controlApi.operator.realms[1].binding=tenant:alpha'
  --set 'keycloak.realmBootstrap.hubRealm.groups={hub-admins}')
azure=(--set cloud.provider=azure --set cloud.azure.platformVaultUrl=https://kv-ax1-platform.vault.azure.net
  --set cloud.azure.tenantId=00000000-0000-0000-0000-000000000000 --set cloud.azure.keyVaultPrefix=ax1
  --set cloud.azure.externalSecretsClientId=22222222-2222-2222-2222-222222222222 --set cloud.azure.controlApiClientId=33333333-3333-3333-3333-333333333333
  --set cloud.azure.clientIds.llmProxy=44444444-4444-4444-4444-444444444444
  --set chat.database.host="$FQDN" --set 'chat.database.cidrs={10.40.16.0/24}' --set controlApi.db.host="$FQDN"
  --set-file chat.database.sslCa="$work/ca.pem" --set-file controlApi.db.sslCa="$work/ca.pem" --set-file keycloak.database.sslCa="$work/ca.pem")
entra=(--set 'keycloak.realmBootstrap.hubRealm.identityProviders[0].alias=microsoft'
  --set 'keycloak.realmBootstrap.hubRealm.identityProviders[0].providerId=microsoft'
  --set "keycloak.realmBootstrap.hubRealm.identityProviders[0].tenantId=$TID"
  --set 'keycloak.realmBootstrap.hubRealm.identityProviders[0].dedicatedApp=true'
  --set 'keycloak.realmBootstrap.hubRealm.identityProviders[0].firstBrokerLogin=auto-create'
  --set "keycloak.realmBootstrap.hubRealm.identityProviders[0].groupClaim.value=$GID"
  --set 'keycloak.realmBootstrap.hubRealm.identityProviders[0].groupClaim.group=hub-admins'
  --set 'keycloak.realmBootstrap.hubRealm.browserLogin.mode=sso-only'
  --set 'keycloak.realmBootstrap.hubRealm.browserLogin.identityProvider=microsoft'
  --set 'keycloak.realmBootstrap.identityProviderCredentials.google=null')

render "${common[@]}" --set chat.database.host=10.0.0.5 --set controlApi.db.host=10.0.0.5 \
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com > "$work/gcp.yaml"
render "${common[@]}" "${azure[@]}" "${entra[@]}" > "$work/azure.yaml"

python3 - "$work/gcp.yaml" "$work/azure.yaml" "$TID" "$GID" > "$work/bootstrap.sh" <<'PY'
import json, sys, yaml
gcp = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
az = [d for d in yaml.safe_load_all(open(sys.argv[2])) if d]
tid, gid = sys.argv[3], sys.argv[4]
key = lambda d: (d["kind"], d["metadata"]["name"])
G, A = {key(d): d for d in gcp}, {key(d): d for d in az}

# gcp: no CA, no Certificate, no https ingress, chat egress on the edge CIDRs.
assert ("ConfigMap", "keycloak-db-ca") not in G and not any(k[0] == "Certificate" for k in G), "gcp renders no A9 objects"
ing = G[("NetworkPolicy", "axle-ingress-keycloak")]["spec"]["ingress"]
assert len(ing) == 1 and [p["port"] for p in ing[0]["ports"]] == [8080, 9000], ing
eg = G[("NetworkPolicy", "axle-egress-mattermost-keycloak")]["spec"]["egress"]
assert eg == [{"to": [{"ipBlock": {"cidr": "198.51.100.7/32"}}], "ports": [{"port": 443, "protocol": "TCP"}]}], eg

# CA ConfigMap in the platform namespace (the keycloakx values mount it at /etc/axle/db-ca).
ca = A[("ConfigMap", "keycloak-db-ca")]
assert ca["metadata"]["namespace"] == "platform" and "BEGIN CERTIFICATE" in ca["data"]["ca.crt"], ca

# Certificate for the public hostname from the edge ClusterIssuer, PKCS#8.
cert = A[("Certificate", "keycloak-tls")]
assert cert["metadata"]["namespace"] == "platform"
assert cert["spec"]["secretName"] == "keycloak-tls" and cert["spec"]["dnsNames"] == ["auth.example.test"], cert["spec"]
assert cert["spec"]["issuerRef"] == {"group": "cert-manager.io", "kind": "ClusterIssuer", "name": "axle-letsencrypt"}
assert cert["spec"]["privateKey"]["encoding"] == "PKCS8"

# Keycloak ingress: the edge rule unchanged, plus the https port from this namespace and every edge-labelled one.
ing = A[("NetworkPolicy", "axle-ingress-keycloak")]["spec"]["ingress"]
assert ing[0] == G[("NetworkPolicy", "axle-ingress-keycloak")]["spec"]["ingress"][0]
assert ing[1] == {"from": [{"podSelector": {}}, {"namespaceSelector": {"matchLabels": {"axle.dev/edge": "true"}}}],
                  "ports": [{"port": 8443, "protocol": "TCP"}]}, ing[1]

# Hub chat: the Keycloak pods on 8443, never the CIDR values; no ipBlock to Keycloak anywhere.
eg = A[("NetworkPolicy", "axle-egress-mattermost-keycloak")]["spec"]["egress"]
assert eg == [{"to": [{"namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "platform"}},
                       "podSelector": {"matchLabels": {"app.kubernetes.io/name": "keycloak"}}}],
               "ports": [{"port": 8443, "protocol": "TCP"}]}], eg
cidrs = [b["ipBlock"]["cidr"] for d in az if d["kind"] == "NetworkPolicy" for r in d["spec"].get("egress", []) for b in r.get("to", []) if "ipBlock" in b]
assert "198.51.100.7/32" not in cidrs, cidrs

# Hub-realm microsoft broker: the shared ExternalSecret (in-vault names) and Job env, no per-slug Secret.
es = A[("ExternalSecret", "keycloak-microsoft-idp")]["spec"]["data"]
assert [d["remoteRef"]["key"] for d in es] == ["platform--keycloak--MICROSOFT-IDP-CLIENT-ID", "platform--keycloak--MICROSOFT-IDP-CLIENT-SECRET"], es
assert not any(k[1].startswith("keycloak-microsoft-idp-") for k in A)
assert ("ExternalSecret", "keycloak-google-idp") not in A, "google credentials are off on this hub"
job = A[("Job", "keycloak-realm-bootstrap")]["spec"]["template"]["spec"]
env = {e["name"] for e in job["containers"][0]["env"]}
assert {"MICROSOFT_IDP_CLIENT_ID", "MICROSOFT_IDP_CLIENT_SECRET"} <= env and "GOOGLE_IDP_CLIENT_ID" not in env, env
cm = A[("ConfigMap", "keycloak-realm-bootstrap")]["data"]
hub = json.loads(cm["realms.json"])["hubRealm"]
assert hub["identityProviders"] == [{"alias": "microsoft", "providerId": "microsoft", "enabled": True, "trustEmail": True,
    "tenantId": tid, "firstBrokerLogin": "auto-create", "protocol": "oidc",
    "groupClaim": {"claim": "groups", "value": gid, "group": "/hub-admins"}}], hub["identityProviders"]
assert hub["browserLogin"] == {"mode": "sso-only", "identityProvider": "microsoft"} and hub["exclusiveUsers"] is False

# Every OIDC client keeps its issuer: Control API issuers, JWKS (in-cluster http) and the Pulse audience are equal.
def capi(by):
    c = next(c for c in by[("Deployment", "control-api")]["spec"]["template"]["spec"]["containers"] if c["name"] == "control-api")
    return {e["name"]: e.get("value") for e in c["env"] if e["name"].startswith("OIDC_")}
assert capi(G) == capi(A), (capi(G), capi(A))
assert capi(A)["OIDC_JWKS_URLS"].startswith("hub=http://keycloak-http.platform.svc.cluster.local:80/realms/hub/"), capi(A)
assert "hub=https://auth.example.test/realms/hub" in capi(A)["OIDC_ISSUERS"], capi(A)
# The gcp bootstrap script carries none of the A9 functions; the azure one does.
gs = G[("ConfigMap", "keycloak-realm-bootstrap")]["data"]["bootstrap.sh"]
assert "entra_oidc_idp" not in gs and "broker-auto-create" not in gs
assert "entra_oidc_idp" in cm["bootstrap.sh"] and "broker-auto-create" in cm["bootstrap.sh"]
print(cm["bootstrap.sh"])
PY

# ensure_idp from the azure script against a stub admin API (the test_realm_idp.sh harness, realm hub).
for fn in ensure_idp lock_email ensure_upn_email_mapper entra_oidc_idp ensure_idp_mapper ensure_entra_oidc_mappers; do
  sed -n "/^$fn() {\$/,/^}\$/p" "$work/bootstrap.sh" >> "$work/fns.sh"
  grep -q "^$fn() {\$" "$work/fns.sh" || fail "$fn not found in bootstrap.sh"
done
PROFILE='{"attributes":[{"name":"email","permissions":{"view":["admin","user"],"edit":["admin","user"]}}]}'
run_idp() {
  local spec=$1 stub_existing=${2:-}
  : > "$work/calls"; rm -f "$work"/body* "$work/created" "$work/flows"
  (
    WORK="$work/api"; mkdir -p "$WORK"
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    log() { :; }
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    fail() { echo "ensure_idp: $*" >&2; exit 1; }
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    login() { :; }
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    ensure_flow() { printf '%s\n' "$2" >> "$work/flows"; echo flow-id; }
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    expect() { [[ "$1" =~ ^($2)$ ]] || fail "$3: HTTP $1"; }
    # shellcheck disable=SC2329  # mock for the sourced script; the indirect call is invisible to shellcheck
    api() {
      printf '%s %s\n' "$1" "$2" >> "$work/calls"
      local n; n=$(wc -l < "$work/calls")
      case "$1 $2" in
        "GET /realms/hub/users/profile") printf '%s' "$PROFILE" > "$WORK/out"; echo 200; return ;;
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
        "POST /realms/hub/identity-provider/instances") printf '%s' "$3" > "$work/created"; echo 201 ;;
        POST*) echo 201 ;;
        "PUT /realms/hub/users/profile") echo 200 ;;
        *) echo 204 ;;
      esac
    }
    # shellcheck disable=SC1090,SC1091  # fns.sh is extracted from the rendered bootstrap at runtime
    source "$work/fns.sh"
    ensure_idp hub "$spec"
  )
}
body() { jq -r "$1" "$work/body"; }
body_of() {
  local n; n=$(grep -n -x -F "$1" "$work/calls" | tail -1 | cut -d: -f1)
  [ -n "$n" ] || fail "no call $1"
  jq -r "$2" "$work/body.$n"
}
I=/realms/hub/identity-provider/instances
SPEC=$(python3 - "$work/azure.yaml" <<'PY'
import json, sys, yaml
cm = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "ConfigMap" and d["metadata"]["name"] == "keycloak-realm-bootstrap")
print(json.dumps(json.loads(cm["data"]["realms.json"])["hubRealm"]["identityProviders"][0]))
PY
)
export MICROSOFT_IDP_CLIENT_ID=hub-broker-cid MICROSOFT_IDP_CLIENT_SECRET=hub-broker-csec
run_idp "$SPEC" 2>"$work/err" || fail "hub entra create: $(cat "$work/err")"
assert_eq "$(cat "$work/calls")" "GET /realms/hub/users/profile
PUT /realms/hub/users/profile
GET $I/microsoft
POST $I
GET $I/microsoft
GET $I/microsoft/mappers
POST $I/microsoft/mappers
GET $I/microsoft/mappers
POST $I/microsoft/mappers
PUT $I/microsoft" "hub entra create: lock e-mail, create disabled, both mappers, then enable"
assert_eq "$(jq -r '.alias + " " + ([.executions[] | .provider + ":" + .requirement] | join(","))' "$work/flows")" \
  "broker-auto-create idp-create-user-if-unique:ALTERNATIVE,idp-auto-link:ALTERNATIVE" "auto-create flow"
assert_eq "$(body_of "POST $I" '[.providerId, .enabled] | join(" ")')" "oidc false" "created as a disabled oidc broker"
assert_eq "$(body '[.alias, .providerId, .enabled, .trustEmail, .firstBrokerLoginFlowAlias] | join(" ")')" \
  "microsoft oidc true true broker-auto-create" "enabled by the final PUT with the auto-create flow"
B="https://login.microsoftonline.com/$TID"
assert_eq "$(body '.config | [.clientId, .clientSecret, .issuer, .authorizationUrl, .tokenUrl, .jwksUrl, .useJwksUrl, .validateSignature, .defaultScope, .disableUserInfo, .clientAuthMethod, .pkceMethod] | join(" ")')" \
  "hub-broker-cid hub-broker-csec $B/v2.0 $B/oauth2/v2.0/authorize $B/oauth2/v2.0/token $B/discovery/v2.0/keys true true openid profile email true client_secret_post S256" \
  "Entra v2.0 endpoints, signature and issuer pinned to the tenant"
assert_eq "$(body '.config | has("tenantId")')" false "no Microsoft-provider keys on the oidc broker"
n=$(grep -n -x -F "POST $I/microsoft/mappers" "$work/calls" | head -1 | cut -d: -f1)
assert_eq "$(jq -c . "$work/body.$n")" \
  "$(jq -nc '{name:"email-from-preferred-username",identityProviderAlias:"microsoft",identityProviderMapper:"oidc-user-attribute-idp-mapper",config:{syncMode:"IMPORT",claim:"preferred_username","user.attribute":"email"}}')" \
  "e-mail from preferred_username"
assert_eq "$(body_of "POST $I/microsoft/mappers" '[.name, .identityProviderMapper, .config.syncMode, .config.claims, .config["are.claim.values.regex"], .config.group] | join(" ")')" \
  "group-from-claim oidc-advanced-group-idp-mapper FORCE [{\"key\":\"groups\",\"value\":\"$GID\"}] false /hub-admins" "groups claim -> /hub-admins"
assert_not_grep 'email-from-upn' "$work/calls" "no Graph-profile mapper on the oidc broker"
# Update in place: mappers by name, IdP by alias; a Microsoft-provider IdP of the same alias is refused.
STUB_MAPPERS='[{"id":"g1","name":"group-from-claim","config":{}},{"id":"e1","name":"email-from-preferred-username","config":{}}]' \
run_idp "$SPEC" '{"alias":"microsoft","providerId":"oidc","internalId":"m1","enabled":true,"config":{"issuer":"stale"}}' 2>"$work/err" \
  || fail "hub entra update: $(cat "$work/err")"
assert_eq "$(grep -c "^POST $I" "$work/calls")" 0 "update creates nothing"
assert_eq "$(body_of "PUT $I/microsoft/mappers/g1" '.id + " " + .config.group')" "g1 /hub-admins" "group mapper re-converged by id"
assert_eq "$(body '[.internalId, .config.issuer] | join(" ")')" "m1 $B/v2.0" "issuer re-pinned"
# EC, C1: a mapper stored with a type no Keycloak factory serves (oidc-user-attribute-mapper) is deleted and re-created.
STUB_MAPPERS='[{"id":"g1","name":"group-from-claim","identityProviderMapper":"oidc-advanced-group-idp-mapper","config":{}},{"id":"e1","name":"email-from-preferred-username","identityProviderMapper":"oidc-user-attribute-mapper","config":{}}]' \
run_idp "$SPEC" '{"alias":"microsoft","providerId":"oidc","internalId":"m1","enabled":true,"config":{}}' 2>"$work/err" \
  || fail "hub entra mapper type repair: $(cat "$work/err")"
assert_eq "$(grep -c -x -F "DELETE $I/microsoft/mappers/e1" "$work/calls")" 1 "wrong-type e-mail mapper deleted"
assert_eq "$(body_of "POST $I/microsoft/mappers" '[.name, .identityProviderMapper] | join(" ")')" \
  "email-from-preferred-username oidc-user-attribute-idp-mapper" "and re-created with Keycloak's type id"
assert_eq "$(grep -c "^DELETE $I/microsoft/mappers/g1" "$work/calls")" 0 "a mapper of the right type is updated, not deleted"
if run_idp "$SPEC" '{"alias":"microsoft","providerId":"microsoft","internalId":"m1","config":{}}' 2>"$work/err"; then fail "a microsoft-provider IdP of the alias must be refused"; fi
grep -q 'not oidc' "$work/err" || fail "refusal names the provider: $(cat "$work/err")"
unset MICROSOFT_IDP_CLIENT_ID MICROSOFT_IDP_CLIENT_SECRET

# Refusals: auto-create and groupClaim are hub-realm only; groupClaim needs a known group; exclusiveUsers + auto-create.
t=(--set 'keycloak.realmBootstrap.tenantRealms[0].slug=alpha' --set 'keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].providerId=microsoft'
  --set "keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].tenantId=$TID")
for extra in 'keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].firstBrokerLogin=auto-create' \
             "keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].groupClaim.value=$GID"; do
  if render "${t[@]}" --set "$extra" --set 'keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].groupClaim.group=pulse-admins' >/dev/null 2>"$work/err"; then fail "tenant realm must refuse $extra"; fi
  grep -q schema "$work/err" || fail "schema refuses $extra: $(cat "$work/err")"
  if render --skip-schema-validation "${t[@]}" --set "$extra" --set 'keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].groupClaim.group=pulse-admins' >/dev/null 2>"$work/err"; then
    fail "template guard refuses $extra"; fi
  grep -q 'only valid on the hub realm' "$work/err" || fail "guard names the hub realm: $(cat "$work/err")"
done
if render "${entra[@]}" --set 'keycloak.realmBootstrap.hubRealm.identityProviders[0].groupClaim.group=operators' >/dev/null 2>"$work/err"; then fail "unknown group must be refused"; fi
grep -q 'neither hubRealm.adminGroup nor a hubRealm.groups entry' "$work/err" || fail "unknown group named: $(cat "$work/err")"
if render "${entra[@]}" --set keycloak.realmBootstrap.hubRealm.exclusiveUsers=true >/dev/null 2>"$work/err"; then fail "exclusiveUsers with auto-create must be refused"; fi
grep -q 'keep exclusiveUsers false' "$work/err" || fail "exclusiveUsers refusal: $(cat "$work/err")"
if render "${entra[@]}" --set 'keycloak.realmBootstrap.hubRealm.identityProviders[0].providerId=google' \
    --set 'keycloak.realmBootstrap.hubRealm.identityProviders[0].tenantId=' >/dev/null 2>&1; then fail "groupClaim on google must be refused"; fi

# keycloak.tls false on azure drops the Certificate and the https ingress; chat.network.keycloakInCluster=false keeps the CIDRs.
render "${common[@]}" "${azure[@]}" --set keycloak.tls.enabled=false --set chat.network.keycloakInCluster=false > "$work/off.yaml"
assert_not_grep '^kind: Certificate$' "$work/off.yaml" "tls off renders no Certificate"
assert_not_grep 'port: 8443' "$work/off.yaml" "tls off renders no https ingress"
assert_grep 'cidr: 198.51.100.7/32' "$work/off.yaml" "keycloakInCluster=false keeps the chat CIDR rule"
pass
