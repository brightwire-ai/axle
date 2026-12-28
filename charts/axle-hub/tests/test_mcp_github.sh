#!/usr/bin/env bash
# mcp-github + governed-gateway + control-api combined Helm render test (GH-04 stacked on GH-03).
# Proves tools.yaml renders cleanly with `repository` effects, mcp-github Deployment/Service/
# ExternalSecret/NetworkPolicies render with expected selectors, and control-api ingress admits
# mcp-github only when mcp.servers.github.enabled=true.
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
out_off=$(mktemp)
trap 'rm -f "$out" "$out_off"' EXIT

PUB=$'-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAqaff4WwR5q1uo+18+k7lm+huZVtWKcRog/m3KwNOG0I=\n-----END PUBLIC KEY-----'
IMG=registry.example.com/axle/mcp-github@sha256:0000000000000000000000000000000000000000000000000000000000000000
CTRL_IMG=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111

render \
  --set controlApi.enabled=true \
  --set controlApi.image="$CTRL_IMG" \
  --set controlApi.db.host=10.0.0.5 \
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com \
  --set 'controlApi.tenants[0].slug=alpha' --set 'controlApi.tenants[0].profile=lite' \
  --set governedGateway.enabled=true \
  --set governedGateway.serviceAccount.gsaEmail=governed-gateway@example-project.iam.gserviceaccount.com \
  --set governedGateway.signing.enabled=true --set "governedGateway.signing.publicKey=$PUB" \
  --set 'governedGateway.tenants.alpha.policySet=default' \
  --set 'governedGateway.tenants.alpha.servers[0]=github' \
  --set 'governedGateway.tenants.alpha.repoAllowlist[0]=example-org/alpha-site' \
  --set mcp.servers.github.enabled=true \
  --set mcp.servers.github.image="$IMG" \
  --set 'mcp.servers.github.platformSecrets[0].env=CONTROL_API_TOKEN' \
  --set 'mcp.servers.github.platformSecrets[0].key=control-api--MCP_GITHUB_TOKEN' \
  > "$out"

python3 - "$out" <<'PY'
import json, sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by_kind_name = {(d["kind"], d["metadata"]["name"]): d for d in docs}

# 1. mcp-github Deployment, Service, ExternalSecret, and NetworkPolicies rendered.
dep = by_kind_name.get(("Deployment", "mcp-github"))
assert dep is not None, "missing Deployment/mcp-github"
container = dep["spec"]["template"]["spec"]["containers"][0]
assert container["securityContext"]["readOnlyRootFilesystem"] is True
env_map = {e["name"]: e for e in container["env"]}
assert "AXLE_TENANT_PUBLIC_KEY_FILE" in env_map
assert env_map["CONTROL_API_TOKEN"]["valueFrom"]["secretKeyRef"] == {
    "name": "mcp-github-platform",
    "key": "CONTROL_API_TOKEN",
}

svc = by_kind_name.get(("Service", "mcp-github"))
assert svc is not None, "missing Service/mcp-github"
assert svc["spec"]["ports"][0]["port"] == 8080

es = by_kind_name.get(("ExternalSecret", "mcp-github-platform"))
assert es is not None, "missing ExternalSecret/mcp-github-platform"
assert es["spec"]["data"][0]["remoteRef"]["key"] == "platform--control-api--MCP_GITHUB_TOKEN"

np_mcp = by_kind_name.get(("NetworkPolicy", "axle-ingress-mcp-github"))
assert np_mcp is not None, "missing NetworkPolicy/axle-ingress-mcp-github"
assert np_mcp["spec"]["podSelector"]["matchLabels"]["app.kubernetes.io/name"] == "mcp-github"
from_mcp = np_mcp["spec"]["ingress"][0]["from"][0]
assert from_mcp["podSelector"]["matchLabels"]["app.kubernetes.io/name"] == "governed-gateway"
assert "namespaceSelector" not in from_mcp and "ipBlock" not in from_mcp

np_ctrl = by_kind_name.get(("NetworkPolicy", "axle-ingress-control-api-mcp-github"))
assert np_ctrl is not None, "missing NetworkPolicy/axle-ingress-control-api-mcp-github"
assert np_ctrl["spec"]["podSelector"]["matchLabels"]["app.kubernetes.io/name"] == "control-api"
from_ctrl = np_ctrl["spec"]["ingress"][0]["from"][0]
assert from_ctrl["podSelector"]["matchLabels"] == {
    "app.kubernetes.io/name": "mcp-github",
    "axle.dev/component": "mcp-server",
}
assert np_ctrl["spec"]["ingress"][0]["ports"][0]["port"] == 8080

# 2. governed-gateway policy ConfigMap includes all 23 github tools and all 20 repository effects.
cm = next(
    d for d in docs
    if d["kind"] == "ConfigMap" and "policy.json" in (d.get("data") or {})
)
policy = json.loads(cm["data"]["policy.json"])
assert "github" in policy["servers"], f"missing github in gateway servers: {policy['servers'].keys()}"
gh = policy["servers"]["github"]
assert gh["upstream"] == "http://mcp-github.platform.svc.cluster.local:8080"
tools = gh["tools"]
assert len(tools) == 23, f"expected 23 github tools, got {len(tools)}"
assert sum(1 for t in tools.values() if t == "read") == 13
assert sum(1 for t in tools.values() if t == "write") == 6
assert sum(1 for t in tools.values() if t == "destructive") == 4
effects = gh.get("effects") or {}
assert len(effects) == 20, f"expected 20 repo-scoped effects, got {len(effects)}"
for unscoped in ("github_status", "github_list_repos", "github_issue_status"):
    assert unscoped not in effects, f"{unscoped} must not declare repository effects"
for tool_name, eff in effects.items():
    assert eff == {"repository": ["repo"]}, f"{tool_name}: unexpected effects {eff}"
assert policy["tenants"]["alpha"]["servers"] == ["github"]
assert policy["tenants"]["alpha"]["repoAllowlist"] == ["example-org/alpha-site"]
PY

# 3. When mcp.servers.github.enabled=false, control-api ingress policy for mcp-github is not rendered.
render \
  --set controlApi.enabled=true \
  --set controlApi.image="$CTRL_IMG" \
  --set controlApi.db.host=10.0.0.5 \
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com \
  --set 'controlApi.tenants[0].slug=alpha' --set 'controlApi.tenants[0].profile=lite' \
  > "$out_off"
assert_not_grep 'axle-ingress-control-api-mcp-github' "$out_off" "networkpolicy stays off when mcp.servers.github.enabled=false"

# 4. Customer-owned GitHub orgs (GCP): SecretStore/mcp-github, 6 optional ExternalSecrets
#    (int--github--alpha--*), deletionPolicy Delete, ConfigMap/mcp-github-tenant-policy.
out_gcp=$(mktemp)
out_azure=$(mktemp)
err_out=$(mktemp)
trap 'rm -f "$out" "$out_off" "$out_gcp" "$out_azure" "$err_out"' EXIT

render \
  --set governedGateway.enabled=true \
  --set governedGateway.serviceAccount.gsaEmail=governed-gateway@example-project.iam.gserviceaccount.com \
  --set governedGateway.signing.enabled=true --set "governedGateway.signing.publicKey=$PUB" \
  --set 'governedGateway.tenants.alpha.policySet=default' \
  --set 'governedGateway.tenants.alpha.servers[0]=github' \
  --set 'governedGateway.tenants.alpha.repoAllowlist[0]=customer-org/app' \
  --set mcp.servers.github.enabled=true \
  --set mcp.servers.github.image="$IMG" \
  --set mcp.servers.github.gsaEmail=mcp-github@example-project.iam.gserviceaccount.com \
  --set 'mcp.servers.github.tenants[0]=alpha' \
  --set 'mcp.servers.github.env.MCP_GITHUB_CUSTOMER_ORGS_ENABLED=true' \
  --set-json 'mcp.servers.github.tenantPolicy={"alpha":{"customerOrgEnabled":true,"writesEnabled":true,"destructiveEnabled":false,"allowPullMerge":false,"orgs":["customer-org"],"repos":["customer-org/app"]}}' \
  > "$out_gcp"

python3 - "$out_gcp" <<'PY_GCP'
import json, sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by_kind_name = {(d["kind"], d["metadata"]["name"]): d for d in docs}

# KSA Workload Identity + SecretStore/mcp-github
sa = by_kind_name.get(("ServiceAccount", "mcp-github"))
assert sa is not None, "missing ServiceAccount/mcp-github"
assert sa["metadata"]["annotations"]["iam.gke.io/gcp-service-account"] == "mcp-github@example-project.iam.gserviceaccount.com"

store = by_kind_name.get(("SecretStore", "mcp-github"))
assert store is not None, "missing SecretStore/mcp-github"
assert store["spec"]["provider"]["gcpsm"]["auth"]["workloadIdentity"]["serviceAccountRef"]["name"] == "mcp-github"

# 6 per-key ExternalSecrets for alpha
expected_keys = ["GITHUB_TOKEN", "APP_ID", "INSTALLATION_ID", "PRIVATE_KEY", "ORGS", "REPOS"]
es_list = [
    d for d in docs
    if d["kind"] == "ExternalSecret" and d["metadata"]["name"].startswith("mcp-github-cred-alpha-")
]
assert len(es_list) == 6, f"expected 6 ExternalSecrets for alpha, got {len(es_list)}"
by_secret_key = {}
for es in es_list:
    assert es["metadata"]["annotations"]["argocd.argoproj.io/sync-wave"] == "5"
    assert es["metadata"]["annotations"]["argocd.argoproj.io/ignore-healthcheck"] == "true"
    assert es["spec"]["secretStoreRef"] == {"kind": "SecretStore", "name": "mcp-github"}
    assert es["spec"]["target"]["deletionPolicy"] == "Delete"
    item = es["spec"]["data"][0]
    by_secret_key[item["secretKey"]] = item["remoteRef"]["key"]

assert by_secret_key == {f"alpha__{k}": f"int--github--alpha--{k}" for k in expected_keys}, by_secret_key

# Deployment mounts all 6 optional projected secrets + tenant-policy ConfigMap + env vars
dep = by_kind_name[("Deployment", "mcp-github")]
pod_spec = dep["spec"]["template"]["spec"]
container = pod_spec["containers"][0]
env_map = {e["name"]: e.get("value") for e in container["env"]}
assert env_map.get("MCP_GITHUB_CUSTOMER_ORGS_ENABLED") == "true"
assert env_map.get("MCP_TENANT_CREDS_DIR") == "/etc/mcp/tenants"
assert env_map.get("MCP_TENANT_POLICY_DIR") == "/etc/mcp/tenant-policy"

creds_vol = next(v for v in pod_spec["volumes"] if v["name"] == "tenant-creds")
sources = [s["secret"] for s in creds_vol["projected"]["sources"]]
assert len(sources) == 6
assert all(s["optional"] is True for s in sources)
assert sorted(s["name"] for s in sources) == sorted(es["metadata"]["name"] for es in es_list)

cm = by_kind_name.get(("ConfigMap", "mcp-github-tenant-policy"))
assert cm is not None, "missing ConfigMap/mcp-github-tenant-policy"
policy_doc = json.loads(cm["data"]["alpha.json"])
assert policy_doc == {
    "customerOrgEnabled": True,
    "writesEnabled": True,
    "destructiveEnabled": False,
    "allowPullMerge": False,
    "orgs": ["customer-org"],
    "repos": ["customer-org/app"],
}, policy_doc
PY_GCP

# 5. Customer-owned GitHub orgs (Azure): per-tenant SecretStore/mcp-github-alpha + 6 ExternalSecrets
#    pointing at the tenant Key Vault with Azure-safe remote keys, deletionPolicy Delete, optional: true.
render \
  --set cloud.provider=azure \
  --set cloud.azure.platformVaultUrl=https://kv-ax1-platform.vault.azure.net \
  --set cloud.azure.tenantId=00000000-0000-0000-0000-000000000000 \
  --set cloud.azure.keyVaultPrefix=ax1 \
  --set cloud.azure.externalSecretsClientId=22222222-2222-2222-2222-222222222222 \
  --set cloud.azure.clientIds.llmProxy=44444444-4444-4444-4444-444444444444 \
  --set cloud.azure.clientIds.governedGateway=55555555-5555-5555-5555-555555555555 \
  --set governedGateway.enabled=true \
  --set governedGateway.signing.enabled=true \
  --set governedGateway.signing.publicKeyFromStore=true \
  --set 'governedGateway.tenants.alpha.policySet=default' \
  --set 'governedGateway.tenants.alpha.servers[0]=github' \
  --set mcp.servers.github.enabled=true \
  --set mcp.servers.github.image="$IMG" \
  --set 'mcp.servers.github.tenants[0]=alpha' \
  --set 'mcp.servers.github.env.MCP_GITHUB_CUSTOMER_ORGS_ENABLED=true' \
  > "$out_azure"

python3 - "$out_azure" <<'PY_AZ'
import sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by_kind_name = {(d["kind"], d["metadata"]["name"]): d for d in docs}

store = by_kind_name.get(("SecretStore", "mcp-github-alpha"))
assert store is not None, "missing Azure per-tenant SecretStore/mcp-github-alpha"
kv = store["spec"]["provider"]["azurekv"]
assert kv["vaultUrl"].startswith("https://kv-ax1-t-") and kv["vaultUrl"].endswith(".vault.azure.net"), kv

expected_keys = ["GITHUB_TOKEN", "APP_ID", "INSTALLATION_ID", "PRIVATE_KEY", "ORGS", "REPOS"]
es_list = [
    d for d in docs
    if d["kind"] == "ExternalSecret" and d["metadata"]["name"].startswith("mcp-github-cred-alpha-")
]
assert len(es_list) == 6, f"expected 6 Azure ExternalSecrets for alpha, got {len(es_list)}"
by_secret_key = {}
for es in es_list:
    assert es["spec"]["secretStoreRef"] == {"kind": "SecretStore", "name": "mcp-github-alpha"}
    assert es["spec"]["target"]["deletionPolicy"] == "Delete"
    item = es["spec"]["data"][0]
    assert "_" not in item["remoteRef"]["key"], f"Azure Key Vault key must not contain underscores: {item}"
    by_secret_key[item["secretKey"]] = item["remoteRef"]["key"]

assert by_secret_key == {
    f"alpha__{k}": f"int--github--{k.replace('_', '-')}" for k in expected_keys
}, by_secret_key

dep = by_kind_name[("Deployment", "mcp-github")]
creds_vol = next(v for v in dep["spec"]["template"]["spec"]["volumes"] if v["name"] == "tenant-creds")
sources = [s["secret"] for s in creds_vol["projected"]["sources"]]
assert len(sources) == 6 and all(s["optional"] is True for s in sources)
PY_AZ

# 6. Schema & template validation for mcp.servers.github.tenantPolicy.
if render \
  --set mcp.servers.github.enabled=true --set mcp.servers.github.image="$IMG" \
  --set 'mcp.servers.github.tenants[0]=alpha' \
  --set-json 'mcp.servers.github.tenantPolicy={"alpha":{"unknownFlag":true}}' \
  >/dev/null 2>"$err_out"; then
  fail "schema accepted unknown key in mcp.servers.github.tenantPolicy"
fi

if render \
  --set mcp.servers.github.enabled=true --set mcp.servers.github.image="$IMG" \
  --set 'mcp.servers.github.tenants[0]=alpha' \
  --set-json 'mcp.servers.github.tenantPolicy={"alpha":{"repos":["customer-org/*"]}}' \
  >/dev/null 2>"$err_out"; then
  fail "schema accepted wildcard repo in mcp.servers.github.tenantPolicy.repos"
fi

if render \
  --set mcp.servers.github.enabled=true --set mcp.servers.github.image="$IMG" \
  --set 'mcp.servers.github.tenants[0]=alpha' \
  --set-json 'mcp.servers.github.tenantPolicy={"alpha":{"repos":["../escape"]}}' \
  >/dev/null 2>"$err_out"; then
  fail "schema accepted traversal repo in mcp.servers.github.tenantPolicy.repos"
fi

if render \
  --set mcp.servers.github.enabled=true --set mcp.servers.github.image="$IMG" \
  --set 'mcp.servers.github.tenants[0]=alpha' \
  --set-json 'mcp.servers.github.tenantPolicy={"alpha":{"orgs":["bad/org"]}}' \
  >/dev/null 2>"$err_out"; then
  fail "schema accepted invalid org in mcp.servers.github.tenantPolicy.orgs"
fi

if render \
  --set mcp.servers.github.enabled=true --set mcp.servers.github.image="$IMG" \
  --set-json 'mcp.servers.github.tenantPolicy={"alpha":{"allowPullMerge":false}}' \
  >/dev/null 2>"$err_out"; then
  fail "template rendered tenantPolicy for tenant absent from mcp.servers.github.tenants"
fi

pass
