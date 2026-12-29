#!/usr/bin/env bash
# Renders with fleet-shaped values and checks the object set and key contracts.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
render \
  --set llmProxy.serviceAccount.gsaEmail=llm-proxy@example-project.iam.gserviceaccount.com \
  --set 'keycloak.network.edgeCidrs[0]=203.0.113.0/24' \
  --set 'keycloak.realmBootstrap.network.apiServerCidrs[0]=198.51.100.0/28' \
  --set 'keycloak.realmBootstrap.tenantRealms[0]=example-tenant' \
  --set 'keycloak.realmBootstrap.hubRealm.clients[0].clientId=argocd' \
  --set 'keycloak.realmBootstrap.hubRealm.clients[0].secretName=keycloak-client-argocd' \
  --set 'keycloak.realmBootstrap.hubRealm.clients[0].redirectUris[0]=https://argocd.example.test/auth/callback' \
  > "$out"

assert_eq "$(count_kind ClusterSecretStore < "$out")" 1 "one ClusterSecretStore"
assert_eq "$(count_kind ExternalSecret < "$out")" 10 "ten ExternalSecrets (keycloak x3 incl. the identity-provider credentials, llm-proxy x3 incl. providers, control-api x2, governed gateway x2)"
assert_eq "$(count_kind NetworkPolicy < "$out")" 2 "keycloak ingress and realm-bootstrap egress NetworkPolicies"
assert_grep 'cidr: 198.51.100.0/28' "$out" "api server cidr"
assert_eq "$(count_kind HealthCheckPolicy < "$out")" 1 "one HealthCheckPolicy"
assert_eq "$(count_kind Job < "$out")" 1 "one Job"
assert_eq "$(count_kind Role < "$out")" 1 "one Role"
assert_eq "$(count_kind ServiceAccount < "$out")" 2 "realm bootstrap and llm-proxy ServiceAccounts (gateway off by default)"
assert_grep 'iam.gke.io/gcp-service-account: "llm-proxy@example-project.iam.gserviceaccount.com"' "$out" "llm-proxy WI annotation"

# Store is restricted to the platform namespace and authenticates as the ESO KSA.
assert_grep '^\s+- platform$' "$out" "store condition namespace"
assert_grep 'namespace: external-secrets' "$out" "ESO KSA namespace"
# Every remoteRef carries the platform prefix; none names a tenant prefix.
assert_eq "$(grep -cE 'key: "platform--[a-z-]+--[A-Za-z_-]+"' "$out")" 15 "fifteen platform-- remoteRefs (nine + the four llm-proxy provider keys + the two keycloak identity-provider keys)"
assert_not_grep 'tenant--' "$out" "rendered output"
# Literal usernames merge, never overwrite, the fetched keys.
assert_grep 'mergePolicy: Merge' "$out" "ESO template merge policy"
# Hostname defaults to auth.<domain>; edge CIDR and ports render.
assert_grep 'value: "https://auth.example.test"' "$out" "KC_PUBLIC_URL"
assert_grep 'cidr: 203.0.113.0/24' "$out" "edge cidr"
assert_grep 'argocd.argoproj.io/hook: Sync' "$out" "realm bootstrap is a Sync-phase hook"
assert_grep 'argocd.argoproj.io/sync-wave: "4"' "$out" "realm bootstrap runs in wave 4 (before the wave-5 credential ExternalSecrets)"
# Realm config carries the admin group, MFA flag, client and tenant realm.
assert_grep 'hub-admins' "$out" "admin group"
assert_grep 'example-tenant' "$out" "tenant realm"
assert_grep 'argocd.example.test/auth/callback' "$out" "redirect uri"
# Role grants no write on anything but secrets, and never delete.
assert_not_grep 'verbs:.*delete' "$out" "Role verbs"

# Operator native client (OP01): public, S256 PKCE, loopback callback on any port,
# groups claim and the mcp-axle audience. Public clients never write a Secret.
operator_values=$(mktemp)
cat > "$operator_values" <<'YAML'
keycloak:
  realmBootstrap:
    hubRealm:
      groups: [operators]
      clients:
        - clientId: codex
          publicClient: true
          pkceMethod: S256
          audiences: [mcp-axle]
          redirectUris: [http://127.0.0.1]
        - clientId: claude-code
          publicClient: true
          pkceMethod: S256
          audiences: [mcp-axle]
          # Loopback forms: Keycloak matches any port on localhost / 127.0.0.1 (RedirectUtils LOOPBACK_INTERFACES), so
          # http://localhost/callback admits Claude Code's http://localhost:<port>/callback; a fixed loopback callback too.
          redirectUris: [http://127.0.0.1, http://localhost/callback, http://localhost:8787/callback]
YAML
render -f "$operator_values" > "$out"
python3 - "$out" <<'PY' || fail "operator public client config"
import json, sys, yaml
cm = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d.get("kind") == "ConfigMap" and "realms.json" in d.get("data", {}))
cfg = json.loads(cm["data"]["realms.json"])
assert cfg["hubRealm"]["groups"] == ["operators"], cfg["hubRealm"]
c = cfg["hubRealm"]["clients"][0]
assert c == {"clientId":"codex", "publicClient":True, "pkceMethod":"S256", "audiences":["mcp-axle"], "redirectUris":["http://127.0.0.1"]}, c
cc = cfg["hubRealm"]["clients"][1]
assert cc["redirectUris"] == ["http://127.0.0.1", "http://localhost/callback", "http://localhost:8787/callback"], cc
script = cm["data"]["bootstrap.sh"]
for expected in ("oidc-audience-mapper", "pkce.code.challenge.method", "no client secret written", ".hubRealm.groups[]?", "standard.token.exchange.enabled"):
    assert expected in script, expected
print("operator public client: PKCE, audience and group rendered")
PY
assert_not_grep 'name: keycloak-client-codex' "$out" "public client Secret"

# Cursor's CLI and desktop sign in at a fixed loopback callback. A bare
# http://localhost redirect is still rejected: that form froze the hub app.
cursor_values=$(mktemp)
cat > "$cursor_values" <<'YAML'
keycloak:
  realmBootstrap:
    hubRealm:
      clients:
        - clientId: cursor
          publicClient: true
          pkceMethod: S256
          audiences: [mcp-axle]
          redirectUris:
            - http://localhost:8787/callback
            - https://www.cursor.com/agents/mcp/oauth/callback
YAML
render -f "$cursor_values" > "$out"
python3 - "$out" <<'PY' || fail "cursor public client config"
import json, sys, yaml
cm = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d.get("kind") == "ConfigMap" and "realms.json" in d.get("data", {}))
c = json.loads(cm["data"]["realms.json"])["hubRealm"]["clients"][0]
assert c["clientId"] == "cursor" and c["publicClient"] is True, c
assert c["redirectUris"] == ["http://localhost:8787/callback", "https://www.cursor.com/agents/mcp/oauth/callback"], c
print("cursor public client: fixed loopback callback rendered")
PY
bare_localhost=$(mktemp)
cat > "$bare_localhost" <<'YAML'
keycloak:
  realmBootstrap:
    hubRealm:
      clients:
        - clientId: cursor
          publicClient: true
          redirectUris: ["http://localhost"]
YAML
if render -f "$bare_localhost" >/dev/null 2>"$bare_localhost.err"; then
  fail "bare http://localhost redirect must stay rejected"
fi
grep -q 'redirectUris' "$bare_localhost.err" || fail "schema did not reject the bare localhost redirect"

exchange_values=$(mktemp)
cat > "$exchange_values" <<'YAML'
keycloak:
  realmBootstrap:
    hubRealm:
      clients:
        - clientId: mcp-axle
          secretName: keycloak-client-mcp-axle
          serviceAccount: true
          tokenExchange: true
          audiences: [control-api]
          redirectUris: []
YAML
render -f "$exchange_values" > "$out"
python3 - "$out" <<'PY' || fail "operator token-exchange client config"
import json, sys, yaml
cm = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d.get("kind") == "ConfigMap" and "realms.json" in d.get("data", {}))
c = json.loads(cm["data"]["realms.json"])["hubRealm"]["clients"][0]
assert c["clientId"] == "mcp-axle" and c["tokenExchange"] is True and c["serviceAccount"] is True, c
assert c["audiences"] == ["control-api"], c
print("operator exchange client: service account and token exchange rendered")
PY

otp_values=$(mktemp)
cat > "$otp_values" <<'YAML'
keycloak:
  realmBootstrap:
    hubRealm:
      clients:
        - clientId: operator
          publicClient: true
          pkceMethod: S256
          audiences: [mcp-axle]
          redirectUris: [http://127.0.0.1]
          requireOtp: true
YAML
render -f "$otp_values" > "$out"
python3 - "$out" <<'PY' || fail "operator otp flow"
import json, sys, yaml
cm = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d.get("kind") == "ConfigMap" and "realms.json" in d.get("data", {}))
c = json.loads(cm["data"]["realms.json"])["hubRealm"]["clients"][0]
assert c["requireOtp"] is True, c
script = cm["data"]["bootstrap.sh"]
for expected in ("operator-otp", "auth-otp-form", "oidc-amr-mapper", 'requirement:"REQUIRED"', "priority:"):
    assert expected in script, expected
print("operator client: otp flow and amr claim rendered")
assert "control-api-mfa" in script and "manage-users" in script, "reset client missing"
PY

# Chat glue (Phase 3 item 11): secrets in chat.namespace, default-deny + allows, edge route, PVC.
render --set chat.enabled=true --set chat.database.host=10.0.0.5 \
  --set 'chat.network.edgeCidrs[0]=203.0.113.0/24' --set 'chat.network.keycloakCidrs[0]=198.51.100.7/32' \
  --set 'chat.network.dnsResolverIps[0]=169.254.20.10' \
  --set 'keycloak.realmBootstrap.hubRealm.clients[0].clientId=mattermost' \
  --set 'keycloak.realmBootstrap.hubRealm.clients[0].secretName=keycloak-client-mattermost' \
  --set 'keycloak.realmBootstrap.hubRealm.clients[0].namespace=hub' \
  --set 'keycloak.realmBootstrap.hubRealm.users[0].username=admin-example' \
  --set 'keycloak.realmBootstrap.hubRealm.users[0].email=admin@example.test' \
  --set 'keycloak.realmBootstrap.hubRealm.users[0].groups[0]=hub-admins' \
  --set 'keycloak.realmBootstrap.hubRealm.users[0].requiredActions={UPDATE_PASSWORD,CONFIGURE_TOTP}' \
  --set 'keycloak.realmBootstrap.hubRealm.users[0].initialPasswordRemoteKey=ADMIN_EXAMPLE_TEMP_PASSWORD' > "$out"
assert_eq "$(count_kind ExternalSecret < "$out")" 13 "platform six (incl. llm-proxy-providers and the keycloak identity-provider credentials) + control-api two + chat DSN + chat keys + user password + gateway tokens + signing key"
assert_grep '^\s+- hub$' "$out" "store also serves the chat namespace"
assert_grep 'MM_CONFIG: "postgres://mattermost:\{\{ .password \| urlquery \}\}@10.0.0.5:5432/mattermost\?sslmode=require' "$out" "DSN assembled by the ESO template, password never in values"
assert_eq "$(count_kind NetworkPolicy < "$out")" 6 "keycloak ingress + chat default-deny, dns, database, keycloak, ingress"
assert_grep 'policyTypes: \[Ingress, Egress\]' "$out" "chat default deny"
assert_grep 'cidr: 10.0.0.5/32' "$out" "chat egress to the database only"
assert_grep 'cidr: 198.51.100.7/32' "$out" "chat egress to keycloak via the edge"
assert_eq "$(count_kind HTTPRoute < "$out")" 1 "chat HTTPRoute"
assert_grep 'value: "https://auth.example.test"' "$out" "KC_PUBLIC_URL"
assert_grep '"hub-threads.example.test"' "$out" "chat hostname defaults to hub-threads.<domain>"
assert_eq "$(count_kind PersistentVolumeClaim < "$out")" 1 "chat data PVC"
assert_grep 'automountServiceAccountToken: false' "$out" "default SA token off in the chat namespace"
assert_eq "$(count_kind Role < "$out")" 2 "realm bootstrap Role in platform and in the client namespace"
assert_grep 'namespace\\":\\"hub\\",\\"secretName\\":\\"keycloak-client-mattermost' "$out" "client namespace reaches the Job config"
assert_grep 'passwordSecret\\":\\"keycloak-user-admin-example' "$out" "user password Secret name reaches the Job config"
assert_not_grep 'initialPasswordRemoteKey' "$out" "remote key stays out of the Job config"
assert_grep 'key: "platform--keycloak--ADMIN_EXAMPLE_TEMP_PASSWORD"' "$out" "user password remoteRef"
# The bootstrap script parses.
python3 - "$out" <<'PY2' | bash -n || fail "bootstrap.sh does not parse"
import sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "ConfigMap" and "bootstrap.sh" in d["data"]:
        print(d["data"]["bootstrap.sh"])
PY2
! render --set chat.enabled=true >/dev/null 2>&1 || fail "chat.enabled without database.host must fail"

# Chat data hooks (Mattermost restore + OpenID link for the hub chat): rendered only when set.
CHAT_BASE=(--set chat.enabled=true --set chat.database.host=10.0.0.5
  --set 'chat.network.edgeCidrs[0]=203.0.113.0/24' --set 'chat.network.keycloakCidrs[0]=198.51.100.7/32')
render "${CHAT_BASE[@]}" > "$out"
assert_not_grep 'chat-hook' "$out" "no hook objects without restore.fromObject or authLink"
assert_grep 'password: "\{\{ .password \}\}"' "$out" "DB Secret also carries the bare password for the hooks"
render "${CHAT_BASE[@]}" \
  --set chat.hooks.image=registry.example.com/axle/module-tools@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set chat.hooks.serviceAccountName=gateway \
  --set chat.restore.fromObject=gs://example-bucket/legacy/x/mattermost.sql.gz \
  --set chat.authLink.enabled=true --set 'chat.authLink.users.admin@example\.test=11111111-2222-3333-4444-555555555555' > "$out"
assert_eq "$(count_kind Job < "$out")" 3 "realm bootstrap + chat restore + chat authlink Jobs"
assert_eq "$(count_kind NetworkPolicy < "$out")" 7 "chat hooks egress policy added"
assert_grep 'name: mattermost-restore$' "$out" "restore Job name"
assert_grep 'name: mattermost-authlink$' "$out" "authlink Job name"
assert_grep 'argocd.argoproj.io/sync-wave: "-2"' "$out" "restore in wave -2"
assert_grep 'argocd.argoproj.io/sync-wave: "-1"' "$out" "authlink in wave -1"
assert_grep 'value: gs://example-bucket/legacy/x/mattermost.sql.gz' "$out" "RESTORE_OBJECT env"
assert_grep '/scripts/restore-once.sh' "$out" "restore runs through the run-once guard"
assert_grep 'users.json: "\{\\"admin@example.test\\":\\"11111111-2222-3333-4444-555555555555\\"\}"' "$out" "authlink map"
assert_grep 'serviceAccountName: gateway' "$out" "hooks run as the Workload Identity KSA"
assert_grep 'cidr: 169.254.169.254/32' "$out" "hooks reach the metadata server"
assert_grep 'cidr: 199.36.153.4/30' "$out" "hooks reach Google APIs"
assert_grep 'key: password$' "$out" "PGPASSWORD from the DB Secret"
python3 - "$out" <<'PY2'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d.get("kind") == "Job" and d["metadata"]["name"].startswith("mattermost-")]
assert len(docs) == 2
for d in docs:
    ps = d["spec"]["template"]["spec"]
    assert ps["automountServiceAccountToken"] is False and ps["restartPolicy"] == "Never"
    c = ps["containers"][0]
    assert c["securityContext"]["readOnlyRootFilesystem"] is True and c["resources"]["limits"]
    assert "@sha256:" in c["image"]
    pw = [e for e in c["env"] if e["name"] == "PGPASSWORD"]
    assert len(pw) == 1 and "valueFrom" in pw[0] and "value" not in pw[0], "PGPASSWORD must come from the Secret"
print("chat hook Jobs: token-less, read-only root, digest-pinned")
PY2
! render "${CHAT_BASE[@]}" --set chat.hooks.serviceAccountName= \
  --set chat.restore.fromObject=gs://example-bucket/x.sql.gz >/dev/null 2>&1 || fail "restore without hooks.serviceAccountName must fail"
! render "${CHAT_BASE[@]}" --set chat.hooks.serviceAccountName=gateway \
  --set chat.restore.fromObject=s3://example-bucket/x.sql.gz >/dev/null 2>&1 || fail "restore object must be gs://"

# Off switches.
render --set platformSecrets.enabled=false --set keycloak.enabled=false --set llmProxy.serviceAccount.create=false > "$out"
assert_eq "$(grep -c '^kind:' "$out")" 0 "everything off renders nothing"

# Schema rejects unknown keys and tenant-shaped literals.
! render --set unknownKey=1 >/dev/null 2>&1 || fail "schema accepted an unknown top-level key"
! render --set llmProxy.promptLogging=true >/dev/null 2>&1 || fail "schema accepted prompt logging"

if [ -n "${KUBECONFORM}" ]; then
  render > "$out"
  kubeconform_validate -strict -ignore-missing-schemas -kubernetes-version 1.31.0 "$out" || fail "kubeconform"
fi
pass

# Tenant realm objects (PRD 14.2 M1 SSO wiring): module clients converge in the tenant realm, their
# secrets land in the platform namespace under the tenant prefix, and only that tenant's ESO
# ServiceAccount may read exactly those Secrets.
out3=$(mktemp)
render \
  --set 'keycloak.realmBootstrap.tenantRealms[0]=example-plain' \
  --set 'keycloak.realmBootstrap.tenantRealms[1].slug=alpha' \
  --set 'keycloak.realmBootstrap.tenantRealms[1].clients[0].clientId=planka' \
  --set 'keycloak.realmBootstrap.tenantRealms[1].clients[0].redirectUris[0]=https://boards.alpha.example.test/oidc-callback' \
  --set 'keycloak.realmBootstrap.tenantRealms[1].clients[1].clientId=twenty' \
  --set 'keycloak.realmBootstrap.tenantRealms[1].clients[1].redirectUris[0]=https://crm.alpha.example.test/oauth2/callback' \
  --set 'keycloak.realmBootstrap.tenantRealms[1].clients[2].clientId=pulse' \
  --set 'keycloak.realmBootstrap.tenantRealms[1].clients[2].audiences[0]=control-api' \
  --set 'keycloak.realmBootstrap.tenantRealms[1].clients[2].redirectUris[0]=https://alpha-pulse.example.test/*' \
  --set 'keycloak.realmBootstrap.tenantRealms[1].clients[3].clientId=control-api' > "$out3"
assert_eq "$(count_kind Role < "$out3")" 2 "realm bootstrap Role + one tenant client-secrets Role"
assert_grep 'name: tenant-client-secrets-alpha' "$out3" "tenant Role"
assert_grep '"tenant--alpha--keycloak-client-planka"' "$out3" "planka hand-off Secret name in the Role"
assert_grep '"tenant--alpha--keycloak-client-twenty"' "$out3" "twenty hand-off Secret name in the Role"
assert_grep 'namespace: spoke-alpha' "$out3" "subject is the tenant ESO ServiceAccount"
assert_grep 'verbs: \[get, list, watch\]' "$out3" "read-only"
assert_not_grep 'tenant-client-secrets-example-plain' "$out3" "string entries render no Role"
python3 - "$out3" <<'PY'
import sys, yaml, json
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "ConfigMap" and "realms.json" in d.get("data", {}):
        realms = json.loads(d["data"]["realms.json"])["tenantRealms"]
        assert realms[0] == {"name": "example-plain", "displayName": "example-plain", "clients": [], "groups": ["pulse-admins", "pulse-viewers", "spoke-admins", "spoke-users"], "groupMembers": {}}, realms[0]
        assert realms[1]["groups"][:2] == ["pulse-admins", "pulse-viewers"], realms[1]
        a = realms[1]; assert a["name"] == "client-alpha" and a["slug"] == "alpha"
        c = {x["clientId"]: x for x in a["clients"]}
        assert c["planka"]["secretName"] == "tenant--alpha--keycloak-client-planka" and c["planka"]["namespace"] == "platform"
        assert c["twenty"]["redirectUris"] == ["https://crm.alpha.example.test/oauth2/callback"]
        # Spoke secret entry: the tenant pulse client carries aud control-api; clients without audiences stay as before.
        assert c["pulse"]["audiences"] == ["control-api"], c["pulse"]
        assert "audiences" not in c["planka"] and "audiences" not in c["control-api"], c
        assert c["control-api"]["redirectUris"] == [] and c["control-api"]["secretName"] == "tenant--alpha--keycloak-client-control-api"
        print("tenant realm objects reach the Job config"); break
else: raise SystemExit("realms.json not found")
PY

# Tenant client audiences are client ids (schema): anything else fails to render.
! render --set 'keycloak.realmBootstrap.tenantRealms[0].slug=alpha' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].clients[0].clientId=pulse' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].clients[0].audiences[0]=Not An Id' >/dev/null 2>&1 || fail "schema accepted a malformed tenant client audience"

# Platform mail (docs/runbooks/platform-mail.md): relay Secret, per-tenant hand-off copy
# and Role entry, Keycloak egress to the relay, smtpServer settings in realms.json.
render --set mail.enabled=true --set 'mail.relay.cidrs[0]=203.0.113.9/32' --set mail.fromDisplayName=Example \
  --set 'keycloak.realmBootstrap.tenantRealms[0].slug=alpha' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].smtpFrom=books@alpha.example.test' \
  --set 'keycloak.realmBootstrap.tenantRealms[1]=plain' > "$out"
assert_eq "$(count_kind ExternalSecret < "$out")" 12 "platform ten (incl. the keycloak identity-provider credentials) + platform-mail + tenant--alpha--mail"
assert_eq "$(grep -c 'key: "platform--mail--SMTP_' "$out")" 10 "five platform--mail-- remoteRefs in each copy"
assert_grep '^\s+name: tenant--alpha--mail$' "$out" "tenant hand-off copy"
assert_not_grep 'tenant--plain--mail' "$out" "no hand-off copy for a slug-less realm"
assert_grep 'egress-keycloak-mail' "$out" "keycloak egress to the relay"
grep -A30 'name: axle-egress-keycloak-mail' "$out" | grep -q 'cidr: 203.0.113.9/32' || fail "relay cidr in the keycloak egress policy"
grep -A30 'name: axle-egress-keycloak-mail' "$out" | grep -q 'port: 587' || fail "relay port in the keycloak egress policy"
grep -B3 -A6 'resourceNames:' "$out" | grep -q '"tenant--alpha--mail"' || fail "Role tenant-client-secrets-alpha names the mail copy"
python3 - "$out" <<'PY' || fail "realms.json mail settings"
import sys, yaml, json
cm = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "ConfigMap" and "realms.json" in d.get("data", {})][0]
r = json.loads(cm["data"]["realms.json"])
assert r["mail"] == {"enabled": True, "fromDisplayName": "Example", "starttls": True, "ssl": False, "resetPasswordAllowed": True, "verifyEmail": False}, r["mail"]
assert r["hubRealm"]["smtpFrom"] == "" and r["tenantRealms"][0]["smtpFrom"] == "books@alpha.example.test", r
sh = cm["data"]["bootstrap.sh"]
assert "smtpServer" in sh and 'resetPasswordAllowed:$reset' in sh and "SMTP_PASSWORD:?" in sh
assert "$SMTP_PASSWORD" not in sh.split("log ")[-1], "password never logged"
PY
for k in SMTP_HOST SMTP_PORT SMTP_USERNAME SMTP_PASSWORD SMTP_FROM; do
  grep -A4 "name: $k\$" "$out" | grep -q 'name: platform-mail' || fail "realm bootstrap env $k from Secret platform-mail"
done
# Off by default: nothing mail-related renders.
render > "$out"
assert_not_grep 'platform--mail|platform-mail|egress-keycloak-mail' "$out" "no mail objects while disabled"

# Platform Google IdP (plan keycloak-idp-sso K2/K3): ESO + Job env + ensure_idp + realms.json pass-through.
out_idp=$(mktemp)
render \
  --set 'keycloak.realmBootstrap.tenantRealms[0].slug=alpha' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].providerId=google' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].alias=google' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].enabled=true' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].trustEmail=true' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].clients[0].clientId=planka' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].clients[0].redirectUris[0]=https://boards.alpha.example.test/oidc-callback' > "$out_idp"
assert_grep 'name: keycloak-google-idp' "$out_idp" "Google IdP ExternalSecret"
assert_grep 'key: "platform--keycloak--GOOGLE_IDP_CLIENT_ID"' "$out_idp" "GOOGLE_IDP_CLIENT_ID remoteRef"
assert_grep 'key: "platform--keycloak--GOOGLE_IDP_CLIENT_SECRET"' "$out_idp" "GOOGLE_IDP_CLIENT_SECRET remoteRef"
assert_grep 'name: GOOGLE_IDP_CLIENT_ID' "$out_idp" "Job env GOOGLE_IDP_CLIENT_ID"
assert_grep 'name: GOOGLE_IDP_CLIENT_SECRET' "$out_idp" "Job env GOOGLE_IDP_CLIENT_SECRET"
grep -A6 'name: GOOGLE_IDP_CLIENT_ID$' "$out_idp" | grep -q 'name: keycloak-google-idp' || fail "GOOGLE_IDP_CLIENT_ID from keycloak-google-idp"
grep -A6 'name: GOOGLE_IDP_CLIENT_SECRET$' "$out_idp" | grep -q 'key: clientSecret' || fail "GOOGLE_IDP_CLIENT_SECRET key clientSecret"
assert_not_grep 'GOOGLE_IDP_CLIENT_SECRET: ' "$out_idp" "no literal google client secret values"
python3 - "$out_idp" <<'PY' || fail "IdP realms.json / bootstrap.sh"
import sys, yaml, json
cm = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "ConfigMap" and "realms.json" in d.get("data", {})][0]
r = json.loads(cm["data"]["realms.json"])
a = next(x for x in r["tenantRealms"] if x.get("slug") == "alpha")
idps = a.get("identityProviders") or []
assert idps and idps[0]["providerId"] == "google" and idps[0]["alias"] == "google", idps
sh = cm["data"]["bootstrap.sh"]
assert "ensure_idp" in sh and "identity-provider/instances" in sh
assert "GOOGLE_IDP_CLIENT_ID:?" in sh or "GOOGLE_IDP_CLIENT_ID required" in sh
assert "$GOOGLE_IDP_CLIENT_SECRET" not in sh.split("log ")[-1], "secret never logged"
print("google idp reaches Job config")
PY
python3 - "$out_idp" <<'PY2' | bash -n || fail "bootstrap.sh with ensure_idp does not parse"
import sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "ConfigMap" and "bootstrap.sh" in d.get("data", {}):
        print(d["data"]["bootstrap.sh"])
PY2

# Platform Microsoft IdP: ESO + Job env only while a realm lists microsoft; tenantId required (GUID).
TID=0A1B2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D
assert_not_grep 'name: (keycloak-microsoft-idp|MICROSOFT_IDP_CLIENT_)|platform--keycloak--MICROSOFT' "$out_idp" "no Microsoft credentials while no realm lists microsoft"
ms=(--set 'keycloak.realmBootstrap.tenantRealms[0].slug=alpha'
    --set 'keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].providerId=google'
    --set 'keycloak.realmBootstrap.tenantRealms[1].slug=beta'
    --set 'keycloak.realmBootstrap.tenantRealms[1].identityProviders[0].alias=microsoft'
    --set 'keycloak.realmBootstrap.tenantRealms[1].identityProviders[0].providerId=microsoft')
out_ms=$(mktemp)
render "${ms[@]}" --set "keycloak.realmBootstrap.tenantRealms[1].identityProviders[0].tenantId=$TID" > "$out_ms"
assert_eq "$(count_kind ExternalSecret < "$out_ms")" 11 "ten + the Microsoft IdP credentials"
assert_grep 'name: keycloak-microsoft-idp' "$out_ms" "Microsoft IdP ExternalSecret"
assert_grep 'key: "platform--keycloak--MICROSOFT_IDP_CLIENT_ID"' "$out_ms" "MICROSOFT_IDP_CLIENT_ID remoteRef"
assert_grep 'key: "platform--keycloak--MICROSOFT_IDP_CLIENT_SECRET"' "$out_ms" "MICROSOFT_IDP_CLIENT_SECRET remoteRef"
grep -A6 'name: MICROSOFT_IDP_CLIENT_ID$' "$out_ms" | grep -q 'name: keycloak-microsoft-idp' || fail "MICROSOFT_IDP_CLIENT_ID from keycloak-microsoft-idp"
grep -A6 'name: MICROSOFT_IDP_CLIENT_SECRET$' "$out_ms" | grep -q 'key: clientSecret' || fail "MICROSOFT_IDP_CLIENT_SECRET key clientSecret"
assert_grep 'name: GOOGLE_IDP_CLIENT_ID' "$out_ms" "Google credentials unchanged next to Microsoft"
python3 - "$out_ms" <<'PY' || fail "Microsoft IdP realms.json"
import sys, yaml, json
cm = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "ConfigMap" and "realms.json" in d.get("data", {})][0]
r = {x["slug"]: x for x in json.loads(cm["data"]["realms.json"])["tenantRealms"]}
assert r["alpha"]["identityProviders"] == [{"alias": "google", "providerId": "google", "enabled": True, "trustEmail": True, "hostedDomain": ""}], r["alpha"]
assert r["beta"]["identityProviders"] == [{"alias": "microsoft", "providerId": "microsoft", "enabled": True, "trustEmail": True, "tenantId": "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"}], r["beta"]
assert "credentialsSecret" not in r["beta"]["identityProviders"][0]
assert "MICROSOFT_IDP_CLIENT_ID:?" in cm["data"]["bootstrap.sh"]
print("microsoft idp reaches Job config")
PY
# Shared-only (no dedicatedApp) keeps today's shared ExternalSecret and Job env:
# no per-realm Secret, no /idp mount. This is the current fleet shape.
assert_not_grep 'keycloak-microsoft-idp-' "$out_ms" "shared-only renders no per-realm Microsoft ExternalSecret"
python3 - "$out_ms" <<'PY' || fail "shared-only Microsoft wiring changed"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
es = [d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"].startswith("keycloak-microsoft-idp")]
assert len(es) == 1 and es[0]["metadata"]["name"] == "keycloak-microsoft-idp", [d["metadata"]["name"] for d in es]
assert es[0]["metadata"]["annotations"]["argocd.argoproj.io/sync-wave"] == "-6"
assert es[0]["spec"] == {
    "refreshInterval": "1h",
    "secretStoreRef": {"kind": "ClusterSecretStore", "name": "axle-platform"},
    "target": {"name": "keycloak-microsoft-idp", "creationPolicy": "Owner", "deletionPolicy": "Retain"},
    "data": [
        {"secretKey": "clientId", "remoteRef": {"key": "platform--keycloak--MICROSOFT_IDP_CLIENT_ID"}},
        {"secretKey": "clientSecret", "remoteRef": {"key": "platform--keycloak--MICROSOFT_IDP_CLIENT_SECRET"}},
    ],
}, es[0]["spec"]
job = next(d for d in docs if d["kind"] == "Job")
c = job["spec"]["template"]["spec"]["containers"][0]
assert [m["name"] for m in c["volumeMounts"]] == ["scripts", "config", "tmp"], c["volumeMounts"]
assert [v["name"] for v in job["spec"]["template"]["spec"]["volumes"]] == ["scripts", "config", "tmp"]
env = {e["name"]: e for e in c["env"] if e["name"].startswith("MICROSOFT_IDP_")}
assert set(env) == {"MICROSOFT_IDP_CLIENT_ID", "MICROSOFT_IDP_CLIENT_SECRET"}, env
for name, key in (("MICROSOFT_IDP_CLIENT_ID", "clientId"), ("MICROSOFT_IDP_CLIENT_SECRET", "clientSecret")):
    ref = env[name]["valueFrom"]["secretKeyRef"]
    assert ref == {"name": "keycloak-microsoft-idp", "key": key}, ref
print("shared-only Microsoft ExternalSecret and Job env unchanged")
PY
# Refused: no tenantId, a non-GUID tenant, hostedDomain on microsoft, tenantId on google, no credentials.
# Each also with --skip-schema-validation, so the template guard holds without the schema.
for skip in "" --skip-schema-validation; do
  ! render $skip "${ms[@]}" >/dev/null 2>&1 || fail "microsoft without tenantId must fail ${skip}"
  err=$(render $skip "${ms[@]}" 2>&1 >/dev/null || true)
  grep -q 'tenantId' <<<"$err" || fail "the missing-tenantId error names tenantId ${skip}"
  for bad in common organizations example.test 0a1b2c3d-4e5f-4a6b-8c7d; do
    ! render $skip "${ms[@]}" --set "keycloak.realmBootstrap.tenantRealms[1].identityProviders[0].tenantId=$bad" >/dev/null 2>&1 \
      || fail "tenantId $bad must fail ${skip}"
  done
  ! render $skip "${ms[@]}" --set "keycloak.realmBootstrap.tenantRealms[1].identityProviders[0].tenantId=$TID" \
    --set 'keycloak.realmBootstrap.tenantRealms[1].identityProviders[0].hostedDomain=example.test' >/dev/null 2>&1 \
    || fail "hostedDomain on microsoft must fail ${skip}"
  ! render $skip "${ms[@]}" --set "keycloak.realmBootstrap.tenantRealms[1].identityProviders[0].tenantId=$TID" \
    --set "keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].tenantId=$TID" >/dev/null 2>&1 \
    || fail "tenantId on google must fail ${skip}"
  ! render $skip "${ms[@]}" --set "keycloak.realmBootstrap.tenantRealms[1].identityProviders[0].tenantId=$TID" \
    --set 'keycloak.realmBootstrap.identityProviderCredentials.microsoft.secretName=' >/dev/null 2>&1 \
    || fail "microsoft without identityProviderCredentials.microsoft.secretName must fail ${skip}"
done
# An empty hostedDomain (copied from a google entry) is harmless on microsoft.
render "${ms[@]}" --set "keycloak.realmBootstrap.tenantRealms[1].identityProviders[0].tenantId=$TID" \
  --set 'keycloak.realmBootstrap.tenantRealms[1].identityProviders[0].hostedDomain=' >/dev/null || fail "empty hostedDomain on microsoft"

# Mixed: one realm on the shared app (Tenant C's shape) and one on its own
# Entra app (Tenant D's shape) renders both ExternalSecrets. Slugs are the
# fleet slugs; the rendered realm name is not asserted here.
EC_TID=11111111-2222-4333-8444-555555555555
out_mix=$(mktemp)
render \
  --set 'keycloak.realmBootstrap.tenantRealms[0].slug=tenant-c' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].alias=microsoft' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].providerId=microsoft' \
  --set "keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].tenantId=$TID" \
  --set 'keycloak.realmBootstrap.tenantRealms[1].slug=tenant-d' \
  --set 'keycloak.realmBootstrap.tenantRealms[1].identityProviders[0].alias=microsoft' \
  --set 'keycloak.realmBootstrap.tenantRealms[1].identityProviders[0].providerId=microsoft' \
  --set "keycloak.realmBootstrap.tenantRealms[1].identityProviders[0].tenantId=$EC_TID" \
  --set 'keycloak.realmBootstrap.tenantRealms[1].identityProviders[0].dedicatedApp=true' > "$out_mix"
assert_eq "$(count_kind ExternalSecret < "$out_mix")" 12 "ten + shared Microsoft + the dedicated Microsoft ExternalSecret"
python3 - "$out_mix" <<'PY' || fail "mixed shared and dedicated Microsoft IdP"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
def es(name):
    return next(d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == name)
shared, dedicated = es("keycloak-microsoft-idp"), es("keycloak-microsoft-idp-tenant-d")
assert shared["metadata"]["annotations"]["argocd.argoproj.io/sync-wave"] == "-6"
assert dedicated["metadata"]["annotations"]["argocd.argoproj.io/sync-wave"] == "-6"
assert shared["spec"]["secretStoreRef"] == dedicated["spec"]["secretStoreRef"] == {"kind": "ClusterSecretStore", "name": "axle-platform"}
assert [d["remoteRef"]["key"] for d in shared["spec"]["data"]] == [
    "platform--keycloak--MICROSOFT_IDP_CLIENT_ID", "platform--keycloak--MICROSOFT_IDP_CLIENT_SECRET"]
assert [d["remoteRef"]["key"] for d in dedicated["spec"]["data"]] == [
    "platform--keycloak--tenant-d--MICROSOFT_IDP_CLIENT_ID",
    "platform--keycloak--tenant-d--MICROSOFT_IDP_CLIENT_SECRET"]
assert [d["secretKey"] for d in dedicated["spec"]["data"]] == ["clientId", "clientSecret"]
assert dedicated["spec"]["target"]["name"] == "keycloak-microsoft-idp-tenant-d"
job = next(d for d in docs if d["kind"] == "Job")
spec = job["spec"]["template"]["spec"]
c = spec["containers"][0]
mounts = {m["name"]: m for m in c["volumeMounts"]}
assert mounts["keycloak-microsoft-idp-tenant-d"]["mountPath"] == "/idp/keycloak-microsoft-idp-tenant-d"
assert mounts["keycloak-microsoft-idp-tenant-d"]["readOnly"] is True
vol = next(v for v in spec["volumes"] if v["name"] == "keycloak-microsoft-idp-tenant-d")
assert vol["secret"]["secretName"] == "keycloak-microsoft-idp-tenant-d"
env = {e["name"]: e["valueFrom"]["secretKeyRef"]["name"] for e in c["env"] if e["name"].startswith("MICROSOFT_IDP_")}
assert env == {"MICROSOFT_IDP_CLIENT_ID": "keycloak-microsoft-idp", "MICROSOFT_IDP_CLIENT_SECRET": "keycloak-microsoft-idp"}
cm = next(d for d in docs if d["kind"] == "ConfigMap" and "realms.json" in d.get("data", {}))
realms = {x["slug"]: x for x in json.loads(cm["data"]["realms.json"])["tenantRealms"]}
assert "credentialsSecret" not in realms["tenant-c"]["identityProviders"][0]
assert realms["tenant-d"]["identityProviders"][0]["credentialsSecret"] == "keycloak-microsoft-idp-tenant-d"
assert realms["tenant-d"]["identityProviders"][0]["tenantId"] == "11111111-2222-4333-8444-555555555555"
sh = cm["data"]["bootstrap.sh"]
assert '/idp/${cs}/clientId' in sh and '/idp/${cs}/clientSecret' in sh
assert "MICROSOFT_IDP_CLIENT_ID:?" in sh and "is missing or empty" in sh
print("mixed shared and dedicated Microsoft IdPs")
PY

# Every microsoft realm dedicated: the shared ExternalSecret and env stay out,
# even while identityProviderCredentials.microsoft.secretName is still set.
out_ded=$(mktemp)
render \
  --set 'keycloak.realmBootstrap.tenantRealms[0].slug=tenant-d' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].providerId=microsoft' \
  --set "keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].tenantId=$EC_TID" \
  --set 'keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].dedicatedApp=true' > "$out_ded"
assert_grep 'name: keycloak-microsoft-idp-tenant-d' "$out_ded" "dedicated ExternalSecret without the shared app"
assert_not_grep 'name: keycloak-microsoft-idp$' "$out_ded" "no shared Microsoft ExternalSecret when every realm is dedicated"
assert_not_grep 'name: MICROSOFT_IDP_CLIENT_' "$out_ded" "no shared Microsoft env when every realm is dedicated"
python3 - "$out_ded" <<'PY' || fail "dedicated-only Job mount"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
job = next(d for d in docs if d["kind"] == "Job")
c = job["spec"]["template"]["spec"]["containers"][0]
names = [m["mountPath"] for m in c["volumeMounts"]]
assert "/idp/keycloak-microsoft-idp-tenant-d" in names, names
assert all(e["name"] != "MICROSOFT_IDP_CLIENT_ID" for e in c["env"])
PY
# A dedicated entry does not need the shared secretName. Empty is not a secret
# name, so the schema refuses it; the template guard is what this checks.
render --skip-schema-validation \
  --set 'keycloak.realmBootstrap.identityProviderCredentials.microsoft.secretName=' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].slug=tenant-d' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].providerId=microsoft' \
  --set "keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].tenantId=$EC_TID" \
  --set 'keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].dedicatedApp=true' \
  --set 'keycloak.realmBootstrap.tenantRealms[1].slug=beta' \
  --set 'keycloak.realmBootstrap.tenantRealms[1].identityProviders[0].providerId=microsoft' \
  --set "keycloak.realmBootstrap.tenantRealms[1].identityProviders[0].tenantId=$TID" \
  --set 'keycloak.realmBootstrap.tenantRealms[1].identityProviders[0].dedicatedApp=true' \
  > "$out_ded" || fail "dedicated microsoft without the shared secretName must render"
assert_grep 'name: keycloak-microsoft-idp-beta$' "$out_ded" "a second dedicated realm gets its own ExternalSecret"
assert_not_grep 'name: MICROSOFT_IDP_CLIENT_' "$out_ded" "two dedicated realms still need no shared env"

# dedicatedApp is microsoft-only; the schema rejects it elsewhere. On the hub realm (plan unit A9) it reads the shared
# credentials (the hub-broker app on azure): no per-slug Secret, the shared ExternalSecret and Job env render.
out_hubded=$(mktemp)
render \
  --set 'keycloak.realmBootstrap.hubRealm.identityProviders[0].providerId=microsoft' \
  --set "keycloak.realmBootstrap.hubRealm.identityProviders[0].tenantId=$TID" \
  --set 'keycloak.realmBootstrap.hubRealm.identityProviders[0].dedicatedApp=true' \
  > "$out_hubded" || fail "dedicatedApp on the hub realm must render"
assert_grep 'name: keycloak-microsoft-idp$' "$out_hubded" "hub-realm microsoft renders the shared ExternalSecret"
assert_grep 'name: MICROSOFT_IDP_CLIENT_ID$' "$out_hubded" "hub-realm microsoft renders the shared Job env"
assert_not_grep 'name: keycloak-microsoft-idp-|credentialsSecret\\"' "$out_hubded" "hub-realm dedicatedApp has no per-slug Secret"
google_err=$(mktemp)
if render \
  --set 'keycloak.realmBootstrap.tenantRealms[0].slug=alpha' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].providerId=google' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].dedicatedApp=true' \
  >/dev/null 2>"$google_err"; then
  fail "dedicatedApp on a non-microsoft provider must fail schema validation"
fi
grep -q 'schema' "$google_err" || fail "dedicatedApp on a non-microsoft provider must fail schema validation (got: $(cat "$google_err"))"
# The template guard holds with schema validation skipped.
! render --skip-schema-validation \
  --set 'keycloak.realmBootstrap.tenantRealms[0].slug=alpha' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].providerId=google' \
  --set 'keycloak.realmBootstrap.tenantRealms[0].identityProviders[0].dedicatedApp=true' \
  >/dev/null 2>&1 || fail "dedicatedApp on a non-microsoft provider must fail without the schema"
