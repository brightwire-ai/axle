#!/usr/bin/env bash
# mcp-pageforge + mcp-drawio + governed-gateway + control-api combined Helm render test.
# Verifies Deployment, Service, ExternalSecret, NetworkPolicies (zero external egress on
# mcp-pageforge, egress: [] preserved on mcp-drawio with mcp-pageforge ingress, control-api
# admits mcp-pageforge only when enabled), and tools.yaml parity (14 tools = 8 read + 6 write).
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
out_off=$(mktemp)
trap 'rm -f "$out" "$out_off"' EXIT

PUB=$'-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAqaff4WwR5q1uo+18+k7lm+huZVtWKcRog/m3KwNOG0I=\n-----END PUBLIC KEY-----'
PF_IMG=registry.example.com/axle/mcp-pageforge@sha256:0000000000000000000000000000000000000000000000000000000000000000
DRAWIO_IMG=registry.example.com/axle/mcp-drawio@sha256:2222222222222222222222222222222222222222222222222222222222222222
CTRL_IMG=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111

# Verify chart tools.yaml is byte-identical to service manifest.
diff -u \
  "$(dirname "$0")/../../../services/mcp/pageforge/tools.yaml" \
  "$(dirname "$0")/../files/mcp/pageforge/tools.yaml" \
  || fail "charts/axle-hub/files/mcp/pageforge/tools.yaml differs from services/mcp/pageforge/tools.yaml"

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
  --set 'governedGateway.tenants.alpha.servers[0]=pageforge' \
  --set mcp.servers.drawio.enabled=true \
  --set mcp.servers.drawio.image="$DRAWIO_IMG" \
  --set mcp.servers.pageforge.enabled=true \
  --set mcp.servers.pageforge.image="$PF_IMG" \
  --set 'mcp.servers.pageforge.platformSecrets[0].env=CONTROL_API_TOKEN' \
  --set 'mcp.servers.pageforge.platformSecrets[0].key=control-api--MCP_PAGEFORGE_TOKEN' \
  > "$out"

python3 - "$out" <<'PY'
import json, sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by_kind_name = {(d["kind"], d["metadata"]["name"]): d for d in docs}

# 1. mcp-pageforge Deployment, Service, ExternalSecret.
dep = by_kind_name.get(("Deployment", "mcp-pageforge"))
assert dep is not None, "missing Deployment/mcp-pageforge"
container = dep["spec"]["template"]["spec"]["containers"][0]
assert container["securityContext"]["readOnlyRootFilesystem"] is True
env_map = {e["name"]: e for e in container["env"]}
assert "AXLE_TENANT_PUBLIC_KEY_FILE" in env_map
assert env_map["CONTROL_API_TOKEN"]["valueFrom"]["secretKeyRef"] == {
    "name": "mcp-pageforge-platform",
    "key": "CONTROL_API_TOKEN",
}

svc = by_kind_name.get(("Service", "mcp-pageforge"))
assert svc is not None, "missing Service/mcp-pageforge"
assert svc["spec"]["ports"][0]["port"] == 8080

es = by_kind_name.get(("ExternalSecret", "mcp-pageforge-platform"))
assert es is not None, "missing ExternalSecret/mcp-pageforge-platform"
assert es["spec"]["data"][0]["remoteRef"]["key"] == "platform--control-api--MCP_PAGEFORGE_TOKEN"

# 2. mcp-pageforge-strict NetworkPolicy: ingress from governed-gateway only; egress strictly control-api, mcp-drawio, kube-dns.
np_pf = by_kind_name.get(("NetworkPolicy", "mcp-pageforge-strict"))
assert np_pf is not None, "missing NetworkPolicy/mcp-pageforge-strict"
assert np_pf["spec"]["podSelector"]["matchLabels"]["app.kubernetes.io/name"] == "mcp-pageforge"
assert set(np_pf["spec"]["policyTypes"]) == {"Ingress", "Egress"}
assert len(np_pf["spec"]["ingress"]) == 1
ing_from = np_pf["spec"]["ingress"][0]["from"][0]
assert ing_from["podSelector"]["matchLabels"]["app.kubernetes.io/name"] == "governed-gateway"
assert "namespaceSelector" not in ing_from and "ipBlock" not in ing_from

egress = np_pf["spec"]["egress"]
assert len(egress) == 3, f"expected 3 egress rules, got {len(egress)}: {egress}"
for rule in egress:
    for dest in rule["to"]:
        assert "ipBlock" not in dest, f"external ipBlock egress forbidden: {rule}"
egress_pods = {
    rule["to"][0]["podSelector"]["matchLabels"]["app.kubernetes.io/name"]
    for rule in egress
    if "podSelector" in rule["to"][0] and "namespaceSelector" not in rule["to"][0]
}
assert egress_pods == {"control-api", "mcp-drawio"}, egress_pods
dns_rule = next(r for r in egress if "namespaceSelector" in r["to"][0])
assert dns_rule["to"][0]["namespaceSelector"]["matchLabels"] == {
    "kubernetes.io/metadata.name": "kube-system"
}
assert dns_rule["to"][0].get("podSelector", {}).get("matchLabels") == {
    "k8s-app": "kube-dns"
}, f"DNS egress must not be namespace-only: {dns_rule}"
assert {(p["port"], p["protocol"]) for p in dns_rule["ports"]} == {(53, "UDP"), (53, "TCP")}

# 3. mcp-drawio-strict keeps egress: [] and admits governed-gateway + mcp-pageforge.
np_drawio = by_kind_name.get(("NetworkPolicy", "mcp-drawio-strict"))
assert np_drawio is not None, "missing NetworkPolicy/mcp-drawio-strict"
assert np_drawio["spec"]["egress"] == [], f"mcp-drawio must remain egress: [], got {np_drawio['spec']['egress']}"
drawio_from = [
    r["from"][0]["podSelector"]["matchLabels"]["app.kubernetes.io/name"]
    for r in np_drawio["spec"]["ingress"]
]
assert set(drawio_from) == {"governed-gateway", "mcp-pageforge"}, drawio_from

# 4. control-api admits mcp-pageforge.
np_ctrl = by_kind_name.get(("NetworkPolicy", "axle-ingress-control-api-mcp-pageforge"))
assert np_ctrl is not None, "missing NetworkPolicy/axle-ingress-control-api-mcp-pageforge"
assert np_ctrl["spec"]["podSelector"]["matchLabels"]["app.kubernetes.io/name"] == "control-api"
from_ctrl = np_ctrl["spec"]["ingress"][0]["from"][0]
assert from_ctrl["podSelector"]["matchLabels"] == {
    "app.kubernetes.io/name": "mcp-pageforge",
    "axle.dev/component": "mcp-server",
}
assert np_ctrl["spec"]["ingress"][0]["ports"][0]["port"] == 8080

# 5. governed-gateway policy ConfigMap renders exact 14 pageforge tools (8 read + 6 write).
cm = next(
    d for d in docs
    if d["kind"] == "ConfigMap" and "policy.json" in (d.get("data") or {})
)
policy = json.loads(cm["data"]["policy.json"])
assert "pageforge" in policy["servers"], f"missing pageforge in gateway servers: {policy['servers'].keys()}"
pf = policy["servers"]["pageforge"]
assert pf["upstream"] == "http://mcp-pageforge.platform.svc.cluster.local:8080"
tools = pf["tools"]
assert len(tools) == 14, f"expected 14 pageforge tools, got {len(tools)}"
assert sum(1 for t in tools.values() if t == "read") == 8
assert sum(1 for t in tools.values() if t == "write") == 6
expected_read = {
    "pageforge_list_folders",
    "pageforge_list_assets",
    "pageforge_resolve_url",
    "pageforge_diagram_read",
    "pageforge_mermaid_read",
    "pageforge_drawio_reference",
    "pageforge_drawio_search_shapes",
    "pageforge_drawio_validate",
}
expected_write = {
    "pageforge_create_folder",
    "pageforge_move_asset",
    "pageforge_diagram_render",
    "pageforge_diagram_save",
    "pageforge_mermaid_render",
    "pageforge_mermaid_save",
}
assert {k for k, v in tools.items() if v == "read"} == expected_read
assert {k for k, v in tools.items() if v == "write"} == expected_write
assert policy["tenants"]["alpha"]["servers"] == ["pageforge"]
PY

# 6. When mcp.servers.pageforge.enabled=false, pageforge policies are absent and drawio admits governed-gateway only.
render \
  --set controlApi.enabled=true \
  --set controlApi.image="$CTRL_IMG" \
  --set controlApi.db.host=10.0.0.5 \
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com \
  --set 'controlApi.tenants[0].slug=alpha' --set 'controlApi.tenants[0].profile=lite' \
  --set mcp.servers.drawio.enabled=true \
  --set mcp.servers.drawio.image="$DRAWIO_IMG" \
  > "$out_off"
assert_not_grep 'axle-ingress-control-api-mcp-pageforge' "$out_off" "control-api ingress stays off when mcp.servers.pageforge.enabled=false"
assert_not_grep 'mcp-pageforge-strict' "$out_off" "mcp-pageforge-strict stays off when disabled"
assert_not_grep 'app.kubernetes.io/name: mcp-pageforge' "$out_off" "drawio does not admit mcp-pageforge when disabled"

pass
