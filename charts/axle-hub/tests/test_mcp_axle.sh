#!/usr/bin/env bash
# mcp-axle edge chart render tests (OP04).
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
trap 'rm -f "$out"' EXIT

DIGEST=sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
CA_BASE=(
  --set controlApi.enabled=true
  --set "controlApi.image=registry.example.com/axle/control-api@$DIGEST"
  --set controlApi.db.host=10.0.0.1
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com
  --set keycloak.hostname=auth.example.test
)

# Off by default: no mcp-axle objects.
render "${CA_BASE[@]}" > "$out"
assert_not_grep 'name: mcp-axle$' "$out" "mcp-axle rendered while disabled"

# Digest pin required.
! render "${CA_BASE[@]}" --set mcpAxle.enabled=true --set mcpAxle.image=registry.example.com/axle/mcp-axle:dev >/dev/null 2>&1 \
  || fail "untagged mcpAxle.image must not render"

render "${CA_BASE[@]}" \
  --set mcpAxle.enabled=true \
  --set "mcpAxle.image=registry.example.com/axle/mcp-axle@$DIGEST" \
  --set mcpAxle.hostname=mcp.example.test \
  --set-json 'mcpAxle.network.edgeCidrs=["130.211.0.0/22","35.191.0.0/16"]' \
  > "$out"

python3 - "$out" <<'PY' || fail "mcp-axle objects"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
kinds = {(d["kind"], d["metadata"]["name"]): d for d in docs}
assert ("Deployment", "mcp-axle") in kinds, sorted(k for k in kinds if k[0] == "Deployment")
# After the realm bootstrap Sync hook (wave 4): the pod mounts the exchange client Secret that hook creates.
assert kinds[("Deployment", "mcp-axle")]["metadata"]["annotations"]["argocd.argoproj.io/sync-wave"] == "5", kinds[("Deployment", "mcp-axle")]["metadata"]
assert ("Service", "mcp-axle") in kinds
assert ("ServiceAccount", "mcp-axle") in kinds
assert ("HTTPRoute", "mcp-axle") in kinds
assert ("HealthCheckPolicy", "mcp-axle") in kinds
dep = kinds[("Deployment", "mcp-axle")]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["MCP_RESOURCE"]["value"] == "https://mcp.example.test/mcp", env["MCP_RESOURCE"]
assert env["OIDC_ISSUER"]["value"] == "https://auth.example.test/realms/hub", env["OIDC_ISSUER"]
assert env["CONTROL_API_BASE"]["value"].startswith("http://control-api."), env["CONTROL_API_BASE"]
assert env["CONTROL_API_AUDIENCE"]["value"] == "control-api"
assert env["MCP_AXLE_CLIENT_ID"]["value"] == "mcp-axle"
assert env["MCP_AXLE_PLANKA_ENABLED"]["value"] == "false"
assert env["MCP_AXLE_PLANKA_ALLOW_WRITES"]["value"] == "false"
assert env["MCP_AXLE_MATTERMOST_ENABLED"]["value"] == "false"
assert env["MCP_AXLE_MATTERMOST_ALLOW_WRITES"]["value"] == "false"
assert env["MCP_AXLE_RUNNERS_ENABLED"]["value"] == "true"
assert env["MCP_AXLE_RUNNERS_ALLOW_WRITES"]["value"] == "false"
assert env["MCP_AXLE_FIRECRAWL_ENABLED"]["value"] == "false"
for name in ("AXLE_CLOUD_PROVIDER", "AZURE_SUBSCRIPTION_ID", "FOUNDRY_RESOURCE_GROUP", "FOUNDRY_ACCOUNT", "FOUNDRY_LOCATION", "FOUNDRY_PROJECT"):
    assert name not in env, name
ca = kinds[("Deployment", "control-api")]
ca_env = {e["name"]: e for e in ca["spec"]["template"]["spec"]["containers"][0]["env"]}
assert ca_env["HUB_PLANKA_ENABLED"]["value"] == "false"
assert ca_env["HUB_PLANKA_ALLOW_WRITES"]["value"] == "false"
assert ca_env["HUB_PLANKA_HUMAN_WRITES"]["value"] == "false"
assert ca_env["HUB_PLANKA_HUMAN_BINDINGS"]["value"] == "[]"
assert ca_env["HUB_PLANKA_PROJECTS"]["value"] == "Axle platform,Hub operations"
assert ca_env["HUB_MATTERMOST_ENABLED"]["value"] == "false"
assert ca_env["HUB_MATTERMOST_ALLOW_WRITES"]["value"] == "false"
assert ca_env["HUB_RUNNERS_ENABLED"]["value"] == "true"
assert ca_env["HUB_RUNNERS_ALLOW_WRITES"]["value"] == "false"
assert ca_env["FIRECRAWL_ENABLED"]["value"] == "false"
assert ca_env["FIRECRAWL_URL"]["value"] == ""
assert ca_env["FIRECRAWL_API_PREFIX"]["value"] == "/v2"
assert "FIRECRAWL_API_KEY" not in ca_env
assert ca_env["HUB_MATTERMOST_HUMAN_WRITES"]["value"] == "false"
assert ca_env["HUB_MATTERMOST_CHANNELS"]["value"] == "hub-ops,hub-gates"
assert ca_env["HUB_PERSONA_MM_ACCOUNTS"]["value"] == ""
assert "HUB_MATTERMOST_ASSISTANT_TOKEN" not in ca_env
assert not any(name.startswith("HUB_PERSONA_MM_TOKEN_") for name in ca_env)
secret = env["MCP_AXLE_CLIENT_SECRET"]["valueFrom"]["secretKeyRef"]
assert secret["name"] == "keycloak-client-mcp-axle"
assert secret["key"] == "clientSecret"
for name, e in env.items():
    val = e.get("value") or ""
    assert "axh_" not in val and "axt_" not in val, name
route = kinds[("HTTPRoute", "mcp-axle")]
assert route["spec"]["hostnames"] == ["mcp.example.test"]
np = [d for d in docs if d["kind"] == "NetworkPolicy" and str(d["metadata"]["name"]).endswith("ingress-control-api-mcp-axle")]
assert np, "missing control-api <- mcp-axle NetworkPolicy"
np2 = [d for d in docs if d["kind"] == "NetworkPolicy" and str(d["metadata"]["name"]).endswith("ingress-mcp-axle")]
assert np2, "missing edge ingress NetworkPolicy"
assert not any(d["kind"] == "HTTPRoute" and d["metadata"]["name"] == "control-api" for d in docs)
print("mcp-axle render ok")
PY

# Azure (NGF): the edge data plane is a pod in the platform namespace, admitted by label; no ipBlock.
render "${CA_BASE[@]}" \
  --set mcpAxle.enabled=true \
  --set "mcpAxle.image=registry.example.com/axle/mcp-axle@$DIGEST" \
  --set mcpAxle.hostname=mcp.example.test \
  --set-json 'mcpAxle.network.edgePodLabels={"gateway.networking.k8s.io/gateway-name":"axle-edge"}' \
  > "$out"

python3 - "$out" <<'PY' || fail "mcp-axle ngf edge ingress"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
np = next(d for d in docs if d["kind"] == "NetworkPolicy" and str(d["metadata"]["name"]).endswith("ingress-mcp-axle"))
froms = np["spec"]["ingress"][0]["from"]
assert froms == [{"podSelector": {"matchLabels": {"gateway.networking.k8s.io/gateway-name": "axle-edge"}}}], froms
assert np["spec"]["ingress"][0]["ports"] == [{"port": 8080, "protocol": "TCP"}], np["spec"]["ingress"][0]["ports"]
print("mcp-axle ngf edge ingress ok")
PY

# Neither CIDRs nor labels: no edge ingress policy (fail closed).
render "${CA_BASE[@]}" \
  --set mcpAxle.enabled=true \
  --set "mcpAxle.image=registry.example.com/axle/mcp-axle@$DIGEST" \
  --set mcpAxle.hostname=mcp.example.test \
  > "$out"
python3 - "$out" <<'PY' || fail "mcp-axle fail-closed ingress"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
assert not [d for d in docs if d["kind"] == "NetworkPolicy" and str(d["metadata"]["name"]).endswith("ingress-mcp-axle")]
print("mcp-axle fail-closed ok")
PY

render "${CA_BASE[@]}" \
  --set mcpAxle.enabled=true \
  --set "mcpAxle.image=registry.example.com/axle/mcp-axle@$DIGEST" \
  --set mcpAxle.hostname=mcp.example.test \
  --set-json 'mcpAxle.network.edgeCidrs=["130.211.0.0/22","35.191.0.0/16"]' \
  --set hubMattermost.assistantTokenSecretName=control-api-mattermost \
  --set hubMattermost.assistantTokenSecretKey=HUB_MATTERMOST_ASSISTANT_TOKEN \
  > "$out"

python3 - "$out" <<'PY' || fail "assistant token secret ref"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
ref = env["HUB_MATTERMOST_ASSISTANT_TOKEN"]["valueFrom"]["secretKeyRef"]
assert ref["name"] == "control-api-mattermost", ref
assert ref["key"] == "HUB_MATTERMOST_ASSISTANT_TOKEN", ref
assert "value" not in env["HUB_MATTERMOST_ASSISTANT_TOKEN"]
print("assistant token secret ref ok")
PY

# A hub persona's own Mattermost bot. The chart syncs an existing Secret
# Manager key and mounts it optional. Spoke personas are not entries.
render "${CA_BASE[@]}" \
  --set-json 'hubMattermost.personaAccounts=[{"persona":"main","username":"carlos-admin","secretComponent":"hub-agents","secretKey":"MM_BOT_TOKEN_MAIN"}]' \
  > "$out"

python3 - "$out" <<'PY' || fail "persona hub account secret"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["HUB_PERSONA_MM_ACCOUNTS"]["value"] == "main"
ref = env["HUB_PERSONA_MM_TOKEN_MAIN"]["valueFrom"]["secretKeyRef"]
assert ref["name"] == "control-api-mm-main", ref
assert ref["key"] == "MM_BOT_TOKEN_MAIN", ref
assert ref["optional"] is True, ref
assert "value" not in env["HUB_PERSONA_MM_TOKEN_MAIN"]
es = next(d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "control-api-mm-main")
assert es["spec"]["target"]["name"] == "control-api-mm-main"
assert es["spec"]["data"][0]["remoteRef"]["key"] == "platform--hub-agents--MM_BOT_TOKEN_MAIN"
print("persona hub account secret ok")
PY

! render "${CA_BASE[@]}" \
  --set-json 'hubMattermost.personaAccounts=[{"persona":"main","username":"carlos-admin","secretComponent":"hub-agents","secretKey":"MM_BOT_TOKEN_MAIN"},{"persona":"main","username":"carlos-admin","secretComponent":"hub-agents","secretKey":"MM_BOT_TOKEN_MAIN"}]' \
  >/dev/null 2>&1 || fail "duplicate persona account must not render"

# scopes_supported for self-registering MCP clients (Claude): only scopes that
# anonymous registration allows. roles / service_account are never advertised.
MCP_ON=(
  --set mcpAxle.enabled=true
  --set "mcpAxle.image=registry.example.com/axle/mcp-axle@$DIGEST"
  --set mcpAxle.hostname=mcp.example.test
)
DCR=keycloak.realmBootstrap.hubRealm.dynamicClientRegistration
scopes_env() {
  python3 -c '
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
print(env["MCP_SCOPES_SUPPORTED"]["value"])
' "$1"
}

# Chart defaults allow offline_access (#699), so the advertised list is the full five.
# roles / service_account / groups stay out: groups is allowed at registration but
# is not a default mcpAxle.scopesSupported entry.
render "${CA_BASE[@]}" "${MCP_ON[@]}" > "$out"
assert_eq "$(scopes_env "$out")" "openid profile email offline_access axle-mcp" "default scopes_supported includes offline_access"

render "${CA_BASE[@]}" "${MCP_ON[@]}" \
  --set-json "$DCR.allowedScopes=[\"openid\",\"profile\",\"email\",\"offline_access\",\"groups\",\"axle-mcp\"]" > "$out"
assert_eq "$(scopes_env "$out")" "openid profile email offline_access axle-mcp" "scopes when offline_access is allowed"

render "${CA_BASE[@]}" "${MCP_ON[@]}" \
  --set-json "$DCR.allowedScopes=[\"openid\",\"profile\",\"email\",\"groups\",\"axle-mcp\"]" > "$out"
assert_eq "$(scopes_env "$out")" "openid profile email axle-mcp" "scope registration refuses is dropped"

render "${CA_BASE[@]}" "${MCP_ON[@]}" \
  --set-json 'mcpAxle.scopesSupported=["openid","roles","service_account","axle-mcp","openid"]' > "$out"
assert_eq "$(scopes_env "$out")" "openid axle-mcp" "roles and service_account are never advertised while registration is open"

render "${CA_BASE[@]}" "${MCP_ON[@]}" --set "$DCR.enabled=false" \
  --set-json 'mcpAxle.scopesSupported=["openid","groups","axle-mcp"]' > "$out"
assert_eq "$(scopes_env "$out")" "openid groups axle-mcp" "closed registration keeps the list as given"

! render "${CA_BASE[@]}" "${MCP_ON[@]}" --set-json 'mcpAxle.scopesSupported=["roles"]' >/dev/null 2>&1 \
  || fail "scopesSupported with no allowed scope must not render"
! render "${CA_BASE[@]}" "${MCP_ON[@]}" --set-json 'mcpAxle.scopesSupported=["openid","bad scope"]' >/dev/null 2>&1 \
  || fail "scopesSupported entry that is not a scope name must not render"

# AX2 assistantClients: empty by default (no env vars emitted); listed clients wire both deployments.
render "${CA_BASE[@]}" "${MCP_ON[@]}" --set controlApi.operator.enabled=true \
  --set-json 'controlApi.operator.realms=[{"binding":"hub"}]' \
  --set controlApi.operator.audience=control-api > "$out"
python3 - "$out" <<'PY' || fail "assistantClients default empty"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
mcp_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
mcp_env = {e["name"]: e for e in mcp_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert "MCP_AXLE_ASSISTANT_CLIENTS" not in mcp_env, mcp_env
assert "CONTROL_API_ASSISTANT_JWKS_URL" not in mcp_env, mcp_env
assert "OIDC_ASSISTANT_CLIENTS" not in ca_env, ca_env
print("assistantClients default empty ok")
PY

render "${CA_BASE[@]}" "${MCP_ON[@]}" --set controlApi.operator.enabled=true \
  --set-json 'controlApi.operator.realms=[{"binding":"hub"}]' \
  --set controlApi.operator.audience=control-api \
  --set-json 'mcpAxle.assistantClients=["axle-admin-example"]' > "$out"
python3 - "$out" <<'PY' || fail "assistantClients wired"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
mcp_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
mcp_env = {e["name"]: e for e in mcp_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert mcp_env["MCP_AXLE_ASSISTANT_CLIENTS"]["value"] == "axle-admin-example", mcp_env
assert mcp_env["CONTROL_API_ASSISTANT_JWKS_URL"]["value"].endswith("/api/hub/assistant/jwks"), mcp_env
assert ca_env["OIDC_ASSISTANT_CLIENTS"]["value"] == "axle-admin-example", ca_env
print("assistantClients wired ok")
PY

! render "${CA_BASE[@]}" "${MCP_ON[@]}" --set-json 'mcpAxle.assistantClients=["bad client id"]' >/dev/null 2>&1 \
  || fail "invalid mcpAxle.assistantClients entry must not render"

# observerTokens.enabled and observerTokens.handoffEnabled: off by default (no env vars emitted);
# handoffEnabled requires enabled=true to wire both control-api and mcp-axle.
render "${CA_BASE[@]}" "${MCP_ON[@]}" > "$out"
python3 - "$out" <<'PY' || fail "observerTokens default off"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
mcp_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
mcp_env = {e["name"]: e for e in mcp_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert "MCP_AXLE_OBSERVER_TOKENS_ENABLED" not in mcp_env, mcp_env
assert "MCP_AXLE_OBSERVER_HANDOFF_ENABLED" not in mcp_env, mcp_env
assert "OBSERVER_TOKENS_ENABLED" not in ca_env, ca_env
assert "OBSERVER_HANDOFF_ENABLED" not in ca_env, ca_env
print("observerTokens default off ok")
PY

render "${CA_BASE[@]}" "${MCP_ON[@]}" --set observerTokens.enabled=true > "$out"
python3 - "$out" <<'PY' || fail "observerTokens enabled wired"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
mcp_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
mcp_env = {e["name"]: e for e in mcp_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert mcp_env["MCP_AXLE_OBSERVER_TOKENS_ENABLED"]["value"] == "true", mcp_env
assert "MCP_AXLE_OBSERVER_HANDOFF_ENABLED" not in mcp_env, mcp_env
assert ca_env["OBSERVER_TOKENS_ENABLED"]["value"] == "true", ca_env
assert "OBSERVER_HANDOFF_ENABLED" not in ca_env, ca_env
print("observerTokens enabled wired ok")
PY

render "${CA_BASE[@]}" "${MCP_ON[@]}" --set observerTokens.enabled=true --set observerTokens.handoffEnabled=true > "$out"
python3 - "$out" <<'PY' || fail "observerTokens handoffEnabled wired"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
mcp_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
mcp_env = {e["name"]: e for e in mcp_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert mcp_env["MCP_AXLE_OBSERVER_TOKENS_ENABLED"]["value"] == "true", mcp_env
assert mcp_env["MCP_AXLE_OBSERVER_HANDOFF_ENABLED"]["value"] == "true", mcp_env
assert ca_env["OBSERVER_TOKENS_ENABLED"]["value"] == "true", ca_env
assert ca_env["OBSERVER_HANDOFF_ENABLED"]["value"] == "true", ca_env
assert ca_env["OBSERVER_HANDOFF_TARGET"]["value"] == "assistant", ca_env
print("observerTokens handoffEnabled wired ok")
PY

# observerTokens.allowWorkflowDispatch, allowRepoWrites, and testbedLeaseEnabled: fail closed on
# production even when true; emitted on both control-api and mcp-axle ONLY when
# hub.deploymentTier=testbed and observerTokens.enabled=true.
render "${CA_BASE[@]}" "${MCP_ON[@]}" \
  --set observerTokens.enabled=true \
  --set observerTokens.testbedLeaseEnabled=true \
  --set observerTokens.allowWorkflowDispatch=true \
  --set observerTokens.allowRepoWrites=true > "$out"
python3 - "$out" <<'PY' || fail "observerTokens write/lease flags must stay off on production"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
mcp_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
mcp_env = {e["name"]: e for e in mcp_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert "MCP_AXLE_OBSERVER_TESTBED_LEASE" not in mcp_env, mcp_env
assert "MCP_AXLE_OBSERVER_WORKFLOW_DISPATCH" not in mcp_env, mcp_env
assert "MCP_AXLE_OBSERVER_REPO_WRITES" not in mcp_env, mcp_env
assert "OBSERVER_TESTBED_LEASE_ENABLED" not in ca_env, ca_env
assert "OBSERVER_ALLOW_WORKFLOW_DISPATCH" not in ca_env, ca_env
assert "OBSERVER_ALLOW_REPO_WRITES" not in ca_env, ca_env
print("observerTokens write and lease flags blocked on production ok")
PY

render "${CA_BASE[@]}" "${MCP_ON[@]}" \
  --set hub.deploymentTier=testbed \
  --set observerTokens.enabled=true \
  --set observerTokens.testbedLeaseEnabled=true \
  --set observerTokens.allowWorkflowDispatch=true \
  --set observerTokens.allowRepoWrites=true > "$out"
python3 - "$out" <<'PY' || fail "observerTokens write/lease flags wired on testbed"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
mcp_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
mcp_env = {e["name"]: e for e in mcp_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert mcp_env["MCP_AXLE_OBSERVER_TESTBED_LEASE"]["value"] == "true", mcp_env
assert mcp_env["MCP_AXLE_OBSERVER_WORKFLOW_DISPATCH"]["value"] == "true", mcp_env
assert mcp_env["MCP_AXLE_OBSERVER_REPO_WRITES"]["value"] == "true", mcp_env
assert ca_env["OBSERVER_TESTBED_LEASE_ENABLED"]["value"] == "true", ca_env
assert ca_env["OBSERVER_ALLOW_WORKFLOW_DISPATCH"]["value"] == "true", ca_env
assert ca_env["OBSERVER_ALLOW_REPO_WRITES"]["value"] == "true", ca_env
print("observerTokens write and lease flags wired on testbed ok")
PY

# Phase 2 fail-closed lock: when hub.deploymentTier=testbed and testbedVerification.enabled=true,
# omit observer auto-verify, workflow-dispatch, and repo-write env vars on both control-api and
# mcp-axle even when legacy observerTokens.* flags are true.
render "${CA_BASE[@]}" "${MCP_ON[@]}" \
  --set hub.deploymentTier=testbed \
  --set testbedVerification.enabled=true \
  --set observerTokens.enabled=true \
  --set observerTokens.testbedAutoVerify=true \
  --set observerTokens.allowWorkflowDispatch=true \
  --set observerTokens.allowRepoWrites=true > "$out"
python3 - "$out" <<'PY' || fail "testbedVerification must lock out legacy observer write/auto-verify env vars"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
mcp_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
mcp_env = {e["name"]: e for e in mcp_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert ca_env["TESTBED_VERIFICATION_ENABLED"]["value"] == "true", ca_env
assert "OBSERVER_TESTBED_AUTO_VERIFY" not in ca_env, ca_env
assert "OBSERVER_ALLOW_WORKFLOW_DISPATCH" not in ca_env, ca_env
assert "OBSERVER_ALLOW_REPO_WRITES" not in ca_env, ca_env
assert "MCP_AXLE_OBSERVER_TESTBED_VERIFY" not in mcp_env, mcp_env
assert "MCP_AXLE_OBSERVER_WORKFLOW_DISPATCH" not in mcp_env, mcp_env
assert "MCP_AXLE_OBSERVER_REPO_WRITES" not in mcp_env, mcp_env
print("testbedVerification phase 2 lock ok on control-api and mcp-axle")
PY

# Foundry reads: mcp-axle gets the same settings as control-api, and only when they are set.
render "${CA_BASE[@]}" "${MCP_ON[@]}" \
  --set cloud.provider=azure \
  --set cloud.azure.platformVaultUrl=https://kv-example-platform.vault.azure.net \
  --set cloud.azure.tenantId=00000000-0000-0000-0000-000000000000 \
  --set cloud.azure.keyVaultPrefix=ax1 \
  --set cloud.azure.controlApiClientId=33333333-3333-3333-3333-333333333333 \
  --set cloud.azure.clientIds.llmProxy=44444444-4444-4444-4444-444444444444 \
  --set-string 'controlApi.db.sslCa=-----BEGIN CERTIFICATE-----' \
  --set cloud.azure.subscriptionId=99999999-9999-9999-9999-999999999999 \
  --set cloud.azure.foundry.resourceGroup=rg-example-platform \
  --set cloud.azure.foundry.account=ai-example \
  --set cloud.azure.foundry.location=eastus2 \
  --set cloud.azure.foundry.project=example \
  > "$out"
python3 - "$out" <<'PY' || fail "foundry env on mcp-axle"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
def env_of(name):
    dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == name)
    return {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
mcp = env_of("mcp-axle")
ca = env_of("control-api")
want = {
    "AXLE_CLOUD_PROVIDER": "azure",
    "AZURE_SUBSCRIPTION_ID": "99999999-9999-9999-9999-999999999999",
    "FOUNDRY_RESOURCE_GROUP": "rg-example-platform",
    "FOUNDRY_ACCOUNT": "ai-example",
    "FOUNDRY_LOCATION": "eastus2",
    "FOUNDRY_PROJECT": "example",
}
for key, value in want.items():
    assert mcp.get(key) == value, (key, mcp.get(key))
    assert ca.get(key) == value, (key, ca.get(key))
print("foundry env on mcp-axle ok")
PY

# Service-account caller allowlist (#2211): omitted by default and when only human/hub-agent callers exist;
# rendered in lockstep with control-api when service-account responders are configured.
render "${CA_BASE[@]}" "${MCP_ON[@]}" > "$out"
python3 - "$out" <<'PY' || fail "serviceAccountCallers default omitted"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert "MCP_AXLE_SERVICE_ACCOUNT_CALLERS" not in env, env
print("serviceAccountCallers default omitted ok")
PY

render "${CA_BASE[@]}" "${MCP_ON[@]}" \
  --set assistantQueue.enabled=true > "$out"
python3 - "$out" <<'PY' || fail "serviceAccountCallers omitted without service-account entries"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["MCP_AXLE_MENTION_QUEUE_ENABLED"]["value"] == "true"
assert "MCP_AXLE_SERVICE_ACCOUNT_CALLERS" not in env, env
print("serviceAccountCallers omitted without service-account entries ok")
PY

render "${CA_BASE[@]}" "${MCP_ON[@]}" \
  --set assistantQueue.enabled=true \
  --set-json 'assistantQueue.queue.callers=[{"kind":"human","role":"hub-admin","scopes":["mentions:read","mentions:ack"]},{"kind":"service-account","clientId":"axle-responder-example","responder":"example","scopes":["mentions:read","mentions:ack","mentions:wait"]}]' \
  > "$out"
python3 - "$out" <<'PY' || fail "serviceAccountCallers wired from assistantQueue"
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
mcp_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
mcp_env = {e["name"]: e for e in mcp_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
sa_callers = json.loads(mcp_env["MCP_AXLE_SERVICE_ACCOUNT_CALLERS"]["value"])
assert sa_callers == [{
    "kind": "service-account",
    "clientId": "axle-responder-example",
    "responder": "example",
    "scopes": ["mentions:read", "mentions:ack", "mentions:wait"],
}], sa_callers
ca_sa = [c for c in json.loads(ca_env["ASSISTANT_QUEUE_CALLERS"]["value"]) if c.get("kind") == "service-account"]
assert sa_callers == ca_sa, (sa_callers, ca_sa)
print("serviceAccountCallers wired from assistantQueue ok")
PY

render "${CA_BASE[@]}" "${MCP_ON[@]}" \
  --set chat.enabled=true \
  --set chat.database.host=10.0.0.5 \
  --set chat.network.enabled=true \
  --set mentionRouter.enabled=true \
  --set assistantQueue.enabled=true \
  --set-json 'mentionRouter.queue.callers=[{"kind":"service-account","clientId":"axle-responder-router","responder":"router","scopes":["mentions:read","mentions:ack"]}]' \
  --set-json 'assistantQueue.queue.callers=[{"kind":"service-account","clientId":"axle-responder-queue","responder":"queue","scopes":["mentions:read"]}]' \
  > "$out"
python3 - "$out" <<'PY' || fail "mentionRouter callers take precedence over assistantQueue callers"
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
mcp_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
mcp_env = {e["name"]: e for e in mcp_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
sa_callers = json.loads(mcp_env["MCP_AXLE_SERVICE_ACCOUNT_CALLERS"]["value"])
assert sa_callers == [{
    "kind": "service-account",
    "clientId": "axle-responder-router",
    "responder": "router",
    "scopes": ["mentions:read", "mentions:ack"],
}], sa_callers
print("mentionRouter precedence ok")
PY

if render "${CA_BASE[@]}" "${MCP_ON[@]}" \
  --set assistantQueue.enabled=true \
  --set-json 'assistantQueue.queue.callers=[{"kind":"service-account","clientId":"axle-responder-example","scopes":["mentions:read","repos:write"]}]' \
  >"$out" 2>&1; then
  fail "escalated service-account caller scope must not render"
fi
assert_grep "value must be one of 'mentions:read', 'mentions:ack', 'mentions:wait'" "$out" "escalated scope error text"

# Policy/memory service-account caller allowlist (#2211): omitted by default and without service-account entries;
# rendered onto mcp-axle in lockstep with control-api HUB_ADMIN_POLICY_CALLERS when policy or memory is enabled.
render "${CA_BASE[@]}" "${MCP_ON[@]}" > "$out"
python3 - "$out" <<'PY' || fail "policyCallers default omitted"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert "MCP_AXLE_POLICY_CALLERS" not in env, env
print("policyCallers default omitted ok")
PY

render "${CA_BASE[@]}" "${MCP_ON[@]}" \
  --set controlApi.hubMemory.enabled=true \
  --set-json 'controlApi.hubAdminPolicy.callers=[{"kind":"hub-agent","persona":"hub-admin-assistant"},{"kind":"service-account","clientId":"axle-responder-example"}]' \
  > "$out"
python3 - "$out" <<'PY' || fail "policyCallers wired with hubMemory"
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
mcp_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
mcp_env = {e["name"]: e for e in mcp_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
mcp_callers = json.loads(mcp_env["MCP_AXLE_POLICY_CALLERS"]["value"])
assert mcp_callers == [{"kind": "service-account", "clientId": "axle-responder-example"}], mcp_callers
ca_sa = [c for c in json.loads(ca_env["HUB_ADMIN_POLICY_CALLERS"]["value"]) if c.get("kind") == "service-account"]
assert mcp_callers == ca_sa, (mcp_callers, ca_sa)
print("policyCallers wired with hubMemory ok")
PY

render "${CA_BASE[@]}" "${MCP_ON[@]}" \
  --set controlApi.fleet.enabled=true \
  --set controlApi.fleet.repo=example-org/example-fleet \
  --set controlApi.hubAdminPolicy.enabled=true \
  --set-json 'controlApi.hubAdminPolicy.callers=[{"kind":"service-account","clientId":"axle-responder-policy"}]' \
  > "$out"
python3 - "$out" <<'PY' || fail "policyCallers wired with hubAdminPolicy"
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
mcp_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
mcp_env = {e["name"]: e for e in mcp_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert json.loads(mcp_env["MCP_AXLE_POLICY_CALLERS"]["value"]) == [
    {"kind": "service-account", "clientId": "axle-responder-policy"}
], mcp_env["MCP_AXLE_POLICY_CALLERS"]
print("policyCallers wired with hubAdminPolicy ok")
PY

# Hub Firecrawl (#2525): defaults to /v2 when enabled, and preserves explicit apiPrefix overrides.
render "${CA_BASE[@]}" "${MCP_ON[@]}" \
  --set hubFirecrawl.enabled=true \
  --set hubFirecrawl.url=http://firecrawl-api.platform.svc:3002 \
  > "$out"
python3 - "$out" <<'PY' || fail "hubFirecrawl v2 default render"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
mcp_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
mcp_env = {e["name"]: e for e in mcp_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert mcp_env["MCP_AXLE_FIRECRAWL_ENABLED"]["value"] == "true", mcp_env["MCP_AXLE_FIRECRAWL_ENABLED"]
assert ca_env["FIRECRAWL_ENABLED"]["value"] == "true", ca_env["FIRECRAWL_ENABLED"]
assert ca_env["FIRECRAWL_URL"]["value"] == "http://firecrawl-api.platform.svc:3002", ca_env["FIRECRAWL_URL"]
assert ca_env["FIRECRAWL_API_PREFIX"]["value"] == "/v2", ca_env["FIRECRAWL_API_PREFIX"]
print("hubFirecrawl v2 default render ok")
PY

render "${CA_BASE[@]}" "${MCP_ON[@]}" \
  --set hubFirecrawl.enabled=true \
  --set hubFirecrawl.url=http://firecrawl-api.platform.svc:3002 \
  --set hubFirecrawl.apiPrefix=/v1 \
  > "$out"
python3 - "$out" <<'PY' || fail "hubFirecrawl explicit apiPrefix override render"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert ca_env["FIRECRAWL_API_PREFIX"]["value"] == "/v1", ca_env["FIRECRAWL_API_PREFIX"]
print("hubFirecrawl explicit apiPrefix override render ok")
PY

pass
