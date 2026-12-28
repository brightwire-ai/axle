#!/usr/bin/env bash
# Opt-in isolated authenticated RAG test caller (gateway.memory.rag.testCaller, GitHub issue #2757).
# Default-off leaves mcp.servers.rag, rag-mcp env, ExternalSecret, and gateway-egress unchanged.
# Enabled adds a sibling MCP client, independent token, isolated egress rule, and strict validation.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
img=registry.example.com/axle/rag-mcp@sha256:2222222222222222222222222222222222222222222222222222222222222222
oid=11111111-1111-4111-8111-111111111111

cat > "$tmp/base.yaml" <<YAML
tenant: {hostname: example.test}
images:
  ragMcp: ${img}
gateway:
  memory:
    rag:
      enabled: true
      transport: http
YAML

# 1. Default-off: zero test-caller wiring anywhere.
render -f "$tmp/base.yaml" > "$tmp/off.yaml"
python3 - "$tmp/off.yaml" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
cfg = json.loads(by[("ConfigMap", "openclaw-base")]["data"]["openclaw.json"])
assert "rag" in cfg["mcp"]["servers"]
assert "rag-test" not in cfg["mcp"]["servers"], cfg["mcp"]["servers"]
pod = by[("Deployment", "gateway")]["spec"]["template"]["spec"]
rag_c = next(c for c in pod["containers"] if c["name"] == "rag-mcp")
env_names = {e["name"] for e in rag_c["env"]}
assert not any(n.startswith("RAG_TEST_") for n in env_names), env_names
assert "POD_NAMESPACE" not in env_names, env_names
es_keys = {d["secretKey"] for d in by[("ExternalSecret", "gateway-tokens")]["spec"]["data"]}
assert "RAG_API_TOKEN" in es_keys and "RAG_TEST_API_TOKEN" not in es_keys, es_keys
egress = by[("NetworkPolicy", "gateway-egress")]["spec"]["egress"]
assert not any(
    peer.get("podSelector", {}).get("matchLabels", {}).get("axle.dev/component") == "rag-api-test"
    for rule in egress for peer in rule.get("to", [])
), egress
PY

# 2. Enabled (same namespace).
cat > "$tmp/on.yaml" <<YAML
tenant: {hostname: example.test}
images:
  ragMcp: ${img}
gateway:
  memory:
    rag:
      enabled: true
      transport: http
      testCaller:
        enabled: true
        url: http://rag-test.spoke-example.svc:8100/
        allowedActors:
          - ${oid}
YAML
render -f "$tmp/on.yaml" > "$tmp/on-rendered.yaml"
python3 - "$tmp/on-rendered.yaml" "$oid" <<'PY'
import json, sys, yaml
oid = sys.argv[2]
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
cfg = json.loads(by[("ConfigMap", "openclaw-base")]["data"]["openclaw.json"])
assert cfg["mcp"]["servers"]["rag"] == {
    "url": "http://127.0.0.1:8096/mcp/rag",
    "transport": "streamable-http",
    "requestTimeoutMs": 60000,
}, cfg["mcp"]["servers"]["rag"]
assert cfg["mcp"]["servers"]["rag-test"] == {
    "url": "http://127.0.0.1:8096/mcp/rag-test",
    "transport": "streamable-http",
    "headers": {"X-Axle-Rag-Caller": "rag-test"},
    "requestTimeoutMs": 60000,
}, cfg["mcp"]["servers"]["rag-test"]
pod = by[("Deployment", "gateway")]["spec"]["template"]["spec"]
rag_c = next(c for c in pod["containers"] if c["name"] == "rag-mcp")
env = {e["name"]: e for e in rag_c["env"]}
assert env["RAG_URL"]["value"].startswith("http://rag-api."), env["RAG_URL"]
assert env["RAG_TOKEN"]["valueFrom"]["secretKeyRef"]["key"] == "RAG_API_TOKEN"
assert env["RAG_TEST_CALLER"]["value"] == "rag-test"
assert env["RAG_TEST_URL"]["value"] == "http://rag-test.spoke-example.svc:8100"
assert env["RAG_TEST_NAMESPACE"]["value"] == "spoke-example", env["RAG_TEST_NAMESPACE"]
assert env["POD_NAMESPACE"] == {
    "name": "POD_NAMESPACE",
    "valueFrom": {"fieldRef": {"fieldPath": "metadata.namespace"}},
}, env["POD_NAMESPACE"]
assert env["RAG_TEST_PORT"]["value"] == "8100", env["RAG_TEST_PORT"]
assert env["RAG_TEST_TOKEN"]["valueFrom"]["secretKeyRef"] == {
    "name": "gateway-tokens",
    "key": "RAG_TEST_API_TOKEN",
    "optional": True,
}
assert env["RAG_TEST_ACTORS"]["value"] == oid
sidecar_c = next(c for c in pod["containers"] + pod.get("initContainers", []) if c["name"] == "sidecar")
sc_env = {e["name"]: e for e in sidecar_c["env"]}
assert sc_env["RAG_STATUS_URL"]["value"].startswith("http://rag-api.")
assert sc_env["RAG_API_TOKEN"]["valueFrom"]["secretKeyRef"]["key"] == "RAG_API_TOKEN"
es_keys = {d["secretKey"] for d in by[("ExternalSecret", "gateway-tokens")]["spec"]["data"]}
assert "RAG_API_TOKEN" in es_keys and "RAG_TEST_API_TOKEN" in es_keys, es_keys
egress = by[("NetworkPolicy", "gateway-egress")]["spec"]["egress"]
assert any(
    peer.get("podSelector", {}).get("matchLabels", {}).get("axle.dev/component") == "rag-api"
    and any(p["port"] == 8100 and p["protocol"] == "TCP" for p in rule.get("ports", []))
    for rule in egress for peer in rule.get("to", [])
), egress
assert any(
    peer.get("podSelector", {}).get("matchLabels", {}).get("axle.dev/component") == "rag-api-test"
    and "namespaceSelector" not in peer
    and any(p["port"] == 8100 and p["protocol"] == "TCP" for p in rule.get("ports", []))
    for rule in egress for peer in rule.get("to", [])
), egress
PY

# 2b. Positive dedicated-Service forms (same namespace).
for url in \
  "http://rag-test:8100" \
  "http://rag-test.spoke-example:8100" \
  "http://rag-test.spoke-example.svc:8100" \
  "http://rag-test.spoke-example.svc.cluster.local:8100" \
  "http://RAG-TEST.SPOKE-EXAMPLE.SVC.CLUSTER.LOCAL.:8100/"; do
  render -f "$tmp/on.yaml" --set "gateway.memory.rag.testCaller.url=${url}" > "$tmp/pos.yaml"
done

# Implicit scheme default ports matching testCaller.port.
render -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-test.spoke-example.svc \
  --set gateway.memory.rag.testCaller.port=80 > "$tmp/pos-http80.yaml"
render -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=https://rag-test.spoke-example.svc \
  --set gateway.memory.rag.testCaller.port=443 > "$tmp/pos-https443.yaml"

# Explicit testCaller.namespace equal to the spoke namespace still allows bare <name>.
render -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.namespace=spoke-example \
  --set gateway.memory.rag.testCaller.url=http://rag-test:8100 > "$tmp/pos-explicit-same-ns.yaml"

# 3. Enabled (cross-namespace with custom selector, port, and tokenKey).
cat > "$tmp/xns.yaml" <<YAML
tenant: {hostname: example.test}
images:
  ragMcp: ${img}
gateway:
  memory:
    rag:
      enabled: true
      transport: http
      testCaller:
        enabled: true
        name: rag-accept
        url: http://rag-accept.rag-test-ns.svc:8200
        port: 8200
        namespace: rag-test-ns
        tokenKey: RAG_ACCEPT_TOKEN
        allowedActors:
          - ${oid}
YAML
render -f "$tmp/xns.yaml" > "$tmp/xns-rendered.yaml"
python3 - "$tmp/xns-rendered.yaml" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
cfg = json.loads(by[("ConfigMap", "openclaw-base")]["data"]["openclaw.json"])
assert cfg["mcp"]["servers"]["rag-accept"]["url"] == "http://127.0.0.1:8096/mcp/rag-accept"
assert cfg["mcp"]["servers"]["rag-accept"]["headers"] == {"X-Axle-Rag-Caller": "rag-accept"}
pod = by[("Deployment", "gateway")]["spec"]["template"]["spec"]
rag_c = next(c for c in pod["containers"] if c["name"] == "rag-mcp")
env = {e["name"]: e for e in rag_c["env"]}
assert env["RAG_TEST_NAMESPACE"]["value"] == "rag-test-ns", env["RAG_TEST_NAMESPACE"]
assert env["POD_NAMESPACE"] == {
    "name": "POD_NAMESPACE",
    "valueFrom": {"fieldRef": {"fieldPath": "metadata.namespace"}},
}, env["POD_NAMESPACE"]
assert env["RAG_TEST_PORT"]["value"] == "8200", env["RAG_TEST_PORT"]
es_keys = {d["secretKey"] for d in by[("ExternalSecret", "gateway-tokens")]["spec"]["data"]}
assert "RAG_ACCEPT_TOKEN" in es_keys
egress = by[("NetworkPolicy", "gateway-egress")]["spec"]["egress"]
assert any(
    peer.get("namespaceSelector", {}).get("matchLabels", {}).get("kubernetes.io/metadata.name") == "rag-test-ns"
    and peer.get("podSelector", {}).get("matchLabels", {}).get("axle.dev/component") == "rag-api-test"
    and any(p["port"] == 8200 and p["protocol"] == "TCP" for p in rule.get("ports", []))
    for rule in egress for peer in rule.get("to", [])
), egress
PY

# 3b. Positive dedicated-Service forms (cross-namespace).
for url in \
  "http://rag-accept.rag-test-ns:8200" \
  "http://rag-accept.rag-test-ns.svc:8200" \
  "http://rag-accept.rag-test-ns.svc.cluster.local:8200" \
  "http://RAG-ACCEPT.RAG-TEST-NS.SVC.CLUSTER.LOCAL.:8200/"; do
  render -f "$tmp/xns.yaml" --set "gateway.memory.rag.testCaller.url=${url}" > "$tmp/xns-pos.yaml"
done

# 4. Negative / fail-closed render & schema checks.
expect_fail() {
  local desc=$1; shift
  if render "$@" > "$tmp/bad.yaml" 2>"$tmp/err"; then
    fail "$desc (render unexpectedly succeeded)"
  fi
}

expect_fail_match() {
  local desc=$1 pattern=$2; shift 2
  if render "$@" > "$tmp/bad.yaml" 2>"$tmp/err"; then
    fail "$desc (render unexpectedly succeeded)"
  fi
  assert_grep "$pattern" "$tmp/err" "$desc stderr"
}

expect_fail "testCaller without rag.enabled" \
  --set gateway.memory.rag.enabled=false \
  --set gateway.memory.rag.testCaller.enabled=true \
  --set gateway.memory.rag.testCaller.url=http://rag-test.spoke-example.svc:8100 \
  --set "gateway.memory.rag.testCaller.allowedActors[0]=${oid}"

expect_fail "testCaller with stdio transport" \
  --set images.ragMcp="$img" \
  --set gateway.memory.rag.enabled=true \
  --set gateway.memory.rag.transport=stdio \
  --set gateway.memory.rag.testCaller.enabled=true \
  --set gateway.memory.rag.testCaller.url=http://rag-test.spoke-example.svc:8100 \
  --set "gateway.memory.rag.testCaller.allowedActors[0]=${oid}"

expect_fail_match "testCaller name colliding with rag" "reserved 'rag-' prefix" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.name=rag

expect_fail_match "testCaller name equal to rag-api" "must not be 'rag' or 'rag-api'" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.name=rag-api

expect_fail_match "testCaller name colliding with mempalace" "reserved 'rag-' prefix" -f "$tmp/on.yaml" \
  --set gateway.memory.mempalace.enabled=true \
  --set gateway.memory.rag.testCaller.name=mempalace

expect_fail_match "testCaller rag-prefixed name colliding with existing mcpPersonaClients entry" \
  "collides with an existing mcp.servers entry" -f "$tmp/on.yaml" \
  --set sidecar.enabled=true \
  --set sidecar.mcpJwt.enabled=true \
  --set gateway.mcpPersonaClients.enabled=true \
  --set 'gateway.mcpPersonaClients.servers[0]=rag' \
  --set 'gateway.mcpPersonaClients.personas[0]=test' \
  --set gateway.memory.rag.testCaller.name=rag-test

expect_fail_match "testCaller empty url" "url is required" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=""

# IP literal rejections (ClusterIP-like IPv4, loopback IPv4, bracketed IPv6).
expect_fail_match "testCaller ClusterIP-like IPv4 rejected" "must not be an IP literal" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://10.96.0.10:8100

expect_fail_match "testCaller loopback IPv4 rejected" "must not be an IP literal" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://127.0.0.1:8100

expect_fail_match "testCaller bracketed IPv6 rejected" "must not be an IP literal" -f "$tmp/on.yaml" \
  --set-string 'gateway.memory.rag.testCaller.url=http://[fd00::2]:8100/'

expect_fail_match "testCaller bracketed IPv6 loopback rejected" "must not be an IP literal" -f "$tmp/on.yaml" \
  --set-string 'gateway.memory.rag.testCaller.url=http://[::1]:8100'

expect_fail_match "testCaller bracketed IPv6 implicit port rejected" "must not be an IP literal" -f "$tmp/on.yaml" \
  --set-string 'gateway.memory.rag.testCaller.url=http://[fd00::2]' \
  --set gateway.memory.rag.testCaller.port=80

expect_fail_match "testCaller bracketed IPv6 rejected with --skip-schema-validation" "must not be an IP literal" \
  --skip-schema-validation -f "$tmp/on.yaml" \
  --set-string 'gateway.memory.rag.testCaller.url=http://[fd00::2]:8100'

# Loopback hostname rejections.
expect_fail_match "testCaller localhost rejected" "must not be a loopback name" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://localhost:8100

expect_fail_match "testCaller localhost.localdomain rejected" "must not be a loopback name" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://localhost.localdomain:8100

expect_fail_match "testCaller rag-test.localhost rejected" "must not be a loopback name" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-test.localhost:8100

# DNS alias, mismatched Service name, and wrong namespace rejections.
expect_fail_match "testCaller DNS alias rag-synthetic rejected" "must match the dedicated Service" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-synthetic:8100

expect_fail_match "testCaller DNS alias rag-test.local rejected" "must match the dedicated Service" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-test.local:8100

expect_fail_match "testCaller DNS alias rag-test.example.test rejected" "must match the dedicated Service" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-test.example.test:8100

expect_fail_match "testCaller non-cluster FQDN rejected" "must match the dedicated Service" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-test.spoke-example.svc.example.com:8100

expect_fail_match "testCaller different service name rag-other rejected" "must match the dedicated Service" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-other.spoke-example.svc:8100

expect_fail_match "testCaller different service name rag-api-test rejected when name is rag-test" "must match the dedicated Service" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-api-test.spoke-example.svc:8100

expect_fail_match "testCaller wrong namespace short form (same-ns)" "must match the dedicated Service" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-test.other-ns:8100

expect_fail_match "testCaller wrong namespace svc form (same-ns)" "must match the dedicated Service" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-test.other-ns.svc:8100

expect_fail_match "testCaller wrong namespace FQDN (same-ns)" "must match the dedicated Service" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-test.other-ns.svc.cluster.local:8100

expect_fail_match "testCaller wrong namespace svc form (cross-ns)" "must match the dedicated Service" -f "$tmp/xns.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-accept.spoke-example.svc:8200

expect_fail_match "testCaller wrong namespace FQDN (cross-ns)" "must match the dedicated Service" -f "$tmp/xns.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-accept.other-ns.svc.cluster.local:8200

expect_fail_match "testCaller bare service name rejected when cross-ns" "must match the dedicated Service" -f "$tmp/xns.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-accept:8200

# Port equality checks (explicit and implicit scheme defaults).
expect_fail_match "testCaller URL port 8200 != port 8100" "must equal gateway.memory.rag.testCaller.port" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-test.spoke-example.svc:8200

expect_fail_match "testCaller URL implicit http 80 != port 8100" "must equal gateway.memory.rag.testCaller.port" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-test.spoke-example.svc

expect_fail_match "testCaller URL implicit https 443 != port 8100" "must equal gateway.memory.rag.testCaller.port" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=https://rag-test.spoke-example.svc

expect_fail_match "testCaller URL port 8100 != port 8200" "must equal gateway.memory.rag.testCaller.port" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.port=8200

expect_fail_match "testCaller URL leading-zero port rejected" "must be an integer between 1 and 65535" \
  --skip-schema-validation -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-test.spoke-example.svc:08100

expect_fail_match "testCaller URL query string rejected" "must not include a query string or fragment" \
  --skip-schema-validation -f "$tmp/on.yaml" \
  --set 'gateway.memory.rag.testCaller.url=http://rag-test.spoke-example.svc:8100?x=1'

expect_fail_match "testCaller URL fragment rejected" "must not include a query string or fragment" \
  --skip-schema-validation -f "$tmp/on.yaml" \
  --set 'gateway.memory.rag.testCaller.url=http://rag-test.spoke-example.svc:8100#frag'

# All-namespace rag-api rejections (kept from earlier fixes).
expect_fail_match "testCaller url targeting bare rag-api service" "must not target the production rag-api Service" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-api:8100

expect_fail_match "testCaller url targeting rag-api.<ns>" "must not target the production rag-api Service" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-api.spoke-example:8100

expect_fail_match "testCaller url targeting rag-api.<ns>.svc" "must not target the production rag-api Service" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-api.spoke-example.svc:8100

expect_fail_match "testCaller url targeting rag-api.<ns>.svc.cluster.local" "must not target the production rag-api Service" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-api.spoke-example.svc.cluster.local:8100

expect_fail_match "testCaller cross-ns url targeting rag-api.prod-ns.svc" "must not target the production rag-api Service" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.namespace=prod-ns \
  --set gateway.memory.rag.testCaller.url=http://rag-api.prod-ns.svc:8100

expect_fail_match "testCaller cross-ns url targeting rag-api.prod-ns.svc.cluster.local" "must not target the production rag-api Service" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.namespace=prod-ns \
  --set gateway.memory.rag.testCaller.url=http://rag-api.prod-ns.svc.cluster.local:8100

expect_fail_match "testCaller cross-ns url targeting rag-api.prod-ns" "must not target the production rag-api Service" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.namespace=prod-ns \
  --set gateway.memory.rag.testCaller.url=http://rag-api.prod-ns:8100

expect_fail_match "testCaller cross-ns url targeting uppercase RAG-API.PROD-NS.SVC.CLUSTER.LOCAL." "must not target the production rag-api Service" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.namespace=prod-ns \
  --set gateway.memory.rag.testCaller.url=http://RAG-API.PROD-NS.SVC.CLUSTER.LOCAL.:8100

# Cross-namespace isolated service named rag-api-test is allowed when testCaller.name matches.
render -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.name=rag-api-test \
  --set gateway.memory.rag.testCaller.namespace=rag-test-ns \
  --set gateway.memory.rag.testCaller.url=http://rag-api-test.rag-test-ns.svc:8100 > "$tmp/xns-rag-api-test.yaml"

# podLabels isolation checks (same-ns and cross-ns), including single-template renders.
expect_fail_match "testCaller podLabels targeting production rag-api component (same-ns)" "must not target the production rag-api component label" -f "$tmp/on.yaml" \
  --set 'gateway.memory.rag.testCaller.podLabels.axle\.dev/component=rag-api'

expect_fail_match "testCaller podLabels targeting production rag-api component (cross-ns)" "must not target the production rag-api component label" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.namespace=prod-ns \
  --set gateway.memory.rag.testCaller.url=http://rag-test.prod-ns.svc:8100 \
  --set 'gateway.memory.rag.testCaller.podLabels.axle\.dev/component=rag-api'

expect_fail_match "testCaller single-template NetworkPolicy render rejects rag-api.prod-ns.svc" "must not target the production rag-api Service" \
  -s templates/networkpolicies.yaml -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.namespace=prod-ns \
  --set gateway.memory.rag.testCaller.url=http://rag-api.prod-ns.svc:8100

expect_fail_match "testCaller single-template NetworkPolicy render rejects IP literal" "must not be an IP literal" \
  -s templates/networkpolicies.yaml -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://10.96.0.10:8100

expect_fail_match "testCaller single-template NetworkPolicy render rejects wrong host" "must match the dedicated Service" \
  -s templates/networkpolicies.yaml -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-synthetic:8100

expect_fail_match "testCaller single-template NetworkPolicy render rejects port mismatch" "must equal gateway.memory.rag.testCaller.port" \
  -s templates/networkpolicies.yaml -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-test.spoke-example.svc:8200

expect_fail_match "testCaller single-template NetworkPolicy render rejects production rag-api podLabels" "must not target the production rag-api component label" \
  -s templates/networkpolicies.yaml -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.namespace=prod-ns \
  --set gateway.memory.rag.testCaller.url=http://rag-test.prod-ns.svc:8100 \
  --set 'gateway.memory.rag.testCaller.podLabels.axle\.dev/component=rag-api'

expect_fail_match "testCaller single-template Deployment render rejects IP literal" "must not be an IP literal" \
  -s templates/deployment-gateway.yaml -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://10.96.0.10:8100

expect_fail_match "testCaller single-template Deployment render rejects wrong host" "must match the dedicated Service" \
  -s templates/deployment-gateway.yaml -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-synthetic:8100

expect_fail_match "testCaller single-template Deployment render rejects port mismatch" "must equal gateway.memory.rag.testCaller.port" \
  -s templates/deployment-gateway.yaml -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://rag-test.spoke-example.svc:8200

expect_fail_match "testCaller podLabels matching custom gateway.memory.rag.podLabels" "must not match gateway.memory.rag.podLabels" -f "$tmp/on.yaml" \
  --set 'gateway.memory.rag.podLabels.axle\.dev/component=rag-api-test' \
  --set gateway.memory.rag.podLabels.app=custom-rag \
  --set gateway.memory.rag.testCaller.podLabels.app=custom-rag

# Reserved isolated label axle.dev/component=rag-api-test is required (exact, case-sensitive).
expect_fail_match "testCaller podLabels omitting axle.dev/component with shared label (same-ns)" \
  "must include the reserved isolated label axle.dev/component=rag-api-test" -f "$tmp/on.yaml" \
  --set 'gateway.memory.rag.testCaller.podLabels.axle\.dev/component=null' \
  --set 'gateway.memory.rag.testCaller.podLabels.app\.kubernetes\.io/name=rag-api'

expect_fail_match "testCaller podLabels omitting axle.dev/component with shared label (cross-ns)" \
  "must include the reserved isolated label axle.dev/component=rag-api-test" -f "$tmp/xns.yaml" \
  --set 'gateway.memory.rag.testCaller.podLabels.axle\.dev/component=null' \
  --set 'gateway.memory.rag.testCaller.podLabels.app\.kubernetes\.io/name=rag-api'

expect_fail_match "testCaller podLabels omitting axle.dev/component with custom app label (cross-ns)" \
  "must include the reserved isolated label axle.dev/component=rag-api-test" -f "$tmp/xns.yaml" \
  --set 'gateway.memory.rag.testCaller.podLabels.axle\.dev/component=null' \
  --set gateway.memory.rag.testCaller.podLabels.app=synthetic-rag

expect_fail_match "testCaller podLabels setting axle.dev/component=other (same-ns)" \
  "must include the reserved isolated label axle.dev/component=rag-api-test" -f "$tmp/on.yaml" \
  --set 'gateway.memory.rag.testCaller.podLabels.axle\.dev/component=other'

expect_fail_match "testCaller podLabels setting axle.dev/component=other (cross-ns)" \
  "must include the reserved isolated label axle.dev/component=rag-api-test" -f "$tmp/xns.yaml" \
  --set 'gateway.memory.rag.testCaller.podLabels.axle\.dev/component=other'

expect_fail_match "testCaller podLabels setting uppercase RAG-API-TEST (same-ns)" \
  "must include the reserved isolated label axle.dev/component=rag-api-test" -f "$tmp/on.yaml" \
  --set 'gateway.memory.rag.testCaller.podLabels.axle\.dev/component=RAG-API-TEST'

expect_fail_match "testCaller podLabels setting uppercase RAG-API-TEST (cross-ns)" \
  "must include the reserved isolated label axle.dev/component=rag-api-test" -f "$tmp/xns.yaml" \
  --set 'gateway.memory.rag.testCaller.podLabels.axle\.dev/component=RAG-API-TEST'

expect_fail_match "testCaller podLabels setting empty axle.dev/component (same-ns)" \
  "must include the reserved isolated label axle.dev/component=rag-api-test" -f "$tmp/on.yaml" \
  --set-string 'gateway.memory.rag.testCaller.podLabels.axle\.dev/component='

# Single-template NetworkPolicy and Deployment renders reject missing/non-reserved component label.
expect_fail_match "testCaller single-template NetworkPolicy omits axle.dev/component (same-ns)" \
  "must include the reserved isolated label axle.dev/component=rag-api-test" \
  -s templates/networkpolicies.yaml -f "$tmp/on.yaml" \
  --set 'gateway.memory.rag.testCaller.podLabels.axle\.dev/component=null' \
  --set 'gateway.memory.rag.testCaller.podLabels.app\.kubernetes\.io/name=rag-api'

expect_fail_match "testCaller single-template NetworkPolicy omits axle.dev/component (cross-ns)" \
  "must include the reserved isolated label axle.dev/component=rag-api-test" \
  -s templates/networkpolicies.yaml -f "$tmp/xns.yaml" \
  --set 'gateway.memory.rag.testCaller.podLabels.axle\.dev/component=null' \
  --set 'gateway.memory.rag.testCaller.podLabels.app\.kubernetes\.io/name=rag-api'

expect_fail_match "testCaller single-template NetworkPolicy sets axle.dev/component=other (same-ns)" \
  "must include the reserved isolated label axle.dev/component=rag-api-test" \
  -s templates/networkpolicies.yaml -f "$tmp/on.yaml" \
  --set 'gateway.memory.rag.testCaller.podLabels.axle\.dev/component=other'

expect_fail_match "testCaller single-template NetworkPolicy sets uppercase RAG-API-TEST (same-ns)" \
  "must include the reserved isolated label axle.dev/component=rag-api-test" \
  -s templates/networkpolicies.yaml -f "$tmp/on.yaml" \
  --set 'gateway.memory.rag.testCaller.podLabels.axle\.dev/component=RAG-API-TEST'

expect_fail_match "testCaller single-template NetworkPolicy sets axle.dev/component=other (cross-ns)" \
  "must include the reserved isolated label axle.dev/component=rag-api-test" \
  -s templates/networkpolicies.yaml -f "$tmp/xns.yaml" \
  --set 'gateway.memory.rag.testCaller.podLabels.axle\.dev/component=other'

expect_fail_match "testCaller single-template Deployment omits axle.dev/component (same-ns)" \
  "must include the reserved isolated label axle.dev/component=rag-api-test" \
  -s templates/deployment-gateway.yaml -f "$tmp/on.yaml" \
  --set 'gateway.memory.rag.testCaller.podLabels.axle\.dev/component=null' \
  --set 'gateway.memory.rag.testCaller.podLabels.app\.kubernetes\.io/name=rag-api'

# Positive checks: default and default-plus-extra labels render with axle.dev/component=rag-api-test
# in both same-namespace and cross-namespace modes, including single-template NetworkPolicy renders.
render -s templates/networkpolicies.yaml -f "$tmp/on.yaml" > "$tmp/np-on-default.yaml"
render -s templates/networkpolicies.yaml -f "$tmp/xns.yaml" > "$tmp/np-xns-default.yaml"
render -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.podLabels.app=synthetic-rag \
  --set gateway.memory.rag.testCaller.podLabels.tier=acceptance > "$tmp/on-extra-labels.yaml"
render -s templates/networkpolicies.yaml -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.podLabels.app=synthetic-rag \
  --set gateway.memory.rag.testCaller.podLabels.tier=acceptance > "$tmp/np-on-extra-labels.yaml"
render -f "$tmp/xns.yaml" \
  --set gateway.memory.rag.testCaller.podLabels.app=synthetic-rag \
  --set gateway.memory.rag.testCaller.podLabels.tier=acceptance > "$tmp/xns-extra-labels.yaml"
render -s templates/networkpolicies.yaml -f "$tmp/xns.yaml" \
  --set gateway.memory.rag.testCaller.podLabels.app=synthetic-rag \
  --set gateway.memory.rag.testCaller.podLabels.tier=acceptance > "$tmp/np-xns-extra-labels.yaml"

python3 - \
  "$tmp/np-on-default.yaml" \
  "$tmp/np-xns-default.yaml" \
  "$tmp/on-extra-labels.yaml" \
  "$tmp/np-on-extra-labels.yaml" \
  "$tmp/xns-extra-labels.yaml" \
  "$tmp/np-xns-extra-labels.yaml" <<'PY'
import sys, yaml

def check(path, expected_labels, expected_port, expected_ns):
    docs = [d for d in yaml.safe_load_all(open(path)) if d]
    by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
    egress = by[("NetworkPolicy", "gateway-egress")]["spec"]["egress"]
    matches = []
    for rule in egress:
        ports = rule.get("ports", [])
        if not any(p["port"] == expected_port and p["protocol"] == "TCP" for p in ports):
            continue
        for peer in rule.get("to", []):
            ml = peer.get("podSelector", {}).get("matchLabels", {})
            if ml != expected_labels:
                continue
            if expected_ns is None:
                if "namespaceSelector" not in peer:
                    matches.append(peer)
            else:
                ns_ml = peer.get("namespaceSelector", {}).get("matchLabels", {})
                if ns_ml == {"kubernetes.io/metadata.name": expected_ns}:
                    matches.append(peer)
    assert len(matches) == 1, f"{path}: expected 1 matching egress peer for {expected_labels}, ns={expected_ns}, port={expected_port}, got {matches} in {egress}"

default_labels = {"axle.dev/component": "rag-api-test"}
extra_labels = {"axle.dev/component": "rag-api-test", "app": "synthetic-rag", "tier": "acceptance"}
check(sys.argv[1], default_labels, 8100, None)
check(sys.argv[2], default_labels, 8200, "rag-test-ns")
check(sys.argv[3], extra_labels, 8100, None)
check(sys.argv[4], extra_labels, 8100, None)
check(sys.argv[5], extra_labels, 8200, "rag-test-ns")
check(sys.argv[6], extra_labels, 8200, "rag-test-ns")
PY

# Caller name length boundary checks (schema and Helm both cap at 41 chars).
name_41="rag-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
name_42="rag-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
assert_eq "${#name_41}" "41" "name_41 length"
assert_eq "${#name_42}" "42" "name_42 length"

render -f "$tmp/on.yaml" \
  --set "gateway.memory.rag.testCaller.name=${name_41}" \
  --set "gateway.memory.rag.testCaller.url=http://${name_41}.spoke-example.svc:8100" > "$tmp/name41.yaml"
python3 - "$tmp/name41.yaml" "$name_41" <<'PY'
import json, sys, yaml
name = sys.argv[2]
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
cfg = json.loads(by[("ConfigMap", "openclaw-base")]["data"]["openclaw.json"])
assert cfg["mcp"]["servers"][name]["url"] == f"http://127.0.0.1:8096/mcp/{name}"
assert cfg["mcp"]["servers"][name]["headers"] == {"X-Axle-Rag-Caller": name}
pod = by[("Deployment", "gateway")]["spec"]["template"]["spec"]
rag_c = next(c for c in pod["containers"] if c["name"] == "rag-mcp")
env = {e["name"]: e for e in rag_c["env"]}
assert env["RAG_TEST_CALLER"]["value"] == name
assert env["RAG_TEST_URL"]["value"] == f"http://{name}.spoke-example.svc:8100"
PY

expect_fail "testCaller 42-char name rejected by schema" -f "$tmp/on.yaml" \
  --set "gateway.memory.rag.testCaller.name=${name_42}"

expect_fail_match "testCaller 42-char name rejected by template validator" "reserved 'rag-' prefix" --skip-schema-validation -f "$tmp/on.yaml" \
  --set "gateway.memory.rag.testCaller.name=${name_42}"

# Production URL host/port collision checks using dedicated Service URLs.
expect_fail_match "testCaller url matching production" "must differ from the production RAG URL host/port" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.url=http://rag-test.spoke-example.svc:8100

expect_fail_match "testCaller url matching production host/port with different path" "must differ from the production RAG URL host/port" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.url=http://rag-test.spoke-example.svc:8100 \
  --set gateway.memory.rag.testCaller.url=http://rag-test.spoke-example.svc:8100/v1

expect_fail_match "testCaller url matching production host with implicit default port" "must differ from the production RAG URL host/port" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.url=http://rag-test.spoke-example.svc \
  --set gateway.memory.rag.testCaller.url=http://rag-test.spoke-example.svc:80 \
  --set gateway.memory.rag.testCaller.port=80

expect_fail_match "testCaller url matching production host case and trailing dot" "must differ from the production RAG URL host/port" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.url=http://rag-test:8100 \
  --set gateway.memory.rag.testCaller.url=http://RAG-TEST.SPOKE-EXAMPLE.SVC.:8100/v1

expect_fail "testCaller embedded credentials rejected by schema" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://user:pass@rag-test.spoke-example.svc:8100

expect_fail_match "testCaller embedded credentials rejected by template validator" "without embedded credentials" --skip-schema-validation -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.url=http://user:pass@rag-test.spoke-example.svc:8100

expect_fail_match "testCaller non-ASCII IDNA rag-api host rejected by template validator" "must include a valid host" --skip-schema-validation -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.namespace=prod-ns \
  --set-string "gateway.memory.rag.testCaller.url=http://rag-api"$'\xe3\x80\x82'"prod-ns.svc:8100"

expect_fail_match "testCaller fullwidth rag-api host rejected by template validator" "must include a valid host" --skip-schema-validation -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.namespace=prod-ns \
  --set-string "gateway.memory.rag.testCaller.url=http://"$'\xef\xbd\x92'"ag-api.prod-ns.svc:8100"

expect_fail_match "testCaller percent-encoded rag-api host rejected by template validator" "must include a valid host" --skip-schema-validation -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.namespace=prod-ns \
  --set-string "gateway.memory.rag.testCaller.url=http://rag%252dapi.prod-ns.svc:8100"

expect_fail "testCaller tokenKey matching production" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.tokenKey=RAG_API_TOKEN

expect_fail "testCaller empty allowedActors" -f "$tmp/base.yaml" \
  --set gateway.memory.rag.testCaller.enabled=true \
  --set gateway.memory.rag.testCaller.url=http://rag-test.spoke-example.svc:8100

expect_fail "testCaller non-uuid allowedActor rejected by schema" -f "$tmp/on.yaml" \
  --set "gateway.memory.rag.testCaller.allowedActors[0]=not-a-uuid"

expect_fail "testCaller empty podLabels" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.podLabels=null

expect_fail "testCaller unknown key rejected by schema" -f "$tmp/on.yaml" \
  --set gateway.memory.rag.testCaller.unexpectedKey=true

pass
