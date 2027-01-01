#!/usr/bin/env bash
# Hub coding subscription path: controlApi.codingGateway stays off by default
# so existing renders gain no token, env, or network rule. When enabled, the
# Control API receives a platform-namespace ExternalSecret copy of the hub
# gateway auth token and the two NetworkPolicy rules that let it reach the
# hub gateway port.
source "$(dirname "$0")/lib.sh"
skip_without_helm

out_off=$(mktemp)
out_on=$(mktemp)
out_azure=$(mktemp)
trap 'rm -f "$out_off" "$out_on" "$out_azure"' EXIT

CA_IMG=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
base=(
  --set controlApi.enabled=true
  --set controlApi.image="$CA_IMG"
  --set controlApi.db.host=10.0.0.5
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com
  --set 'controlApi.tenants[0].slug=alpha'
)

# Default off: no token env, no ExternalSecret, no coding-gateway NetworkPolicy.
render "${base[@]}" > "$out_off"
assert_not_grep 'HUB_GATEWAY_TOKEN' "$out_off" "HUB_GATEWAY_TOKEN absent when codingGateway is off"
assert_not_grep 'HUB_GATEWAY_URL' "$out_off" "HUB_GATEWAY_URL absent when codingGateway is off"
assert_not_grep 'control-api-hub-gateway' "$out_off" "no hub gateway token ExternalSecret when codingGateway is off"
assert_not_grep 'egress-control-api-hub-gateway' "$out_off" "no Control API egress to the hub gateway when codingGateway is off"
assert_not_grep 'ingress-hub-gateway-control-api' "$out_off" "no hub gateway ingress from the Control API when codingGateway is off"
assert_not_grep 'platform--hub-agents--GATEWAY_AUTH_TOKEN' "$out_off" "hub gateway auth token is not synced into the platform namespace by default"

# Chart defaults keep the flag off even when the Control API is disabled.
render > "$out_off"
assert_not_grep 'HUB_GATEWAY_TOKEN' "$out_off" "chart defaults do not mention HUB_GATEWAY_TOKEN"
assert_not_grep 'control-api-hub-gateway' "$out_off" "chart defaults render no hub gateway token Secret"

# Opt-in: synced token, env, and both network rules.
render "${base[@]}" --set controlApi.codingGateway.enabled=true > "$out_on"
python3 - "$out_on" <<'PY' || fail "codingGateway enabled render"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]

es = next(
    (d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "control-api-hub-gateway"),
    None,
)
assert es is not None, "ExternalSecret/control-api-hub-gateway missing"
assert es["metadata"]["namespace"] == "platform", es["metadata"]
assert es["spec"]["secretStoreRef"] == {"kind": "ClusterSecretStore", "name": "axle-platform"}, es["spec"]["secretStoreRef"]
assert es["spec"]["target"]["name"] == "control-api-hub-gateway", es["spec"]["target"]
data = es["spec"]["data"]
assert data == [{
    "secretKey": "HUB_GATEWAY_TOKEN",
    "remoteRef": {"key": "platform--hub-agents--GATEWAY_AUTH_TOKEN"},
}], data

dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["HUB_GATEWAY_URL"]["value"] == "http://gateway.hub.svc.cluster.local:3737", env.get("HUB_GATEWAY_URL")
assert env["HUB_GATEWAY_TOKEN"]["valueFrom"]["secretKeyRef"] == {
    "name": "control-api-hub-gateway",
    "key": "HUB_GATEWAY_TOKEN",
}, env.get("HUB_GATEWAY_TOKEN")
assert "value" not in env["HUB_GATEWAY_TOKEN"], "token must not be inlined"

egress = next(
    (d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "axle-egress-control-api-hub-gateway"),
    None,
)
assert egress is not None, "Control API egress NetworkPolicy missing"
assert egress["metadata"]["namespace"] == "platform", egress["metadata"]
assert egress["spec"]["podSelector"]["matchLabels"] == {"app.kubernetes.io/name": "control-api"}, egress["spec"]["podSelector"]
assert egress["spec"]["policyTypes"] == ["Egress"], egress["spec"]["policyTypes"]
rule = egress["spec"]["egress"][0]
assert rule["ports"] == [{"port": 3737, "protocol": "TCP"}], rule["ports"]
peer = rule["to"][0]
assert peer["namespaceSelector"]["matchLabels"]["kubernetes.io/metadata.name"] == "hub", peer
assert peer["podSelector"]["matchLabels"] == {"axle.dev/component": "gateway"}, peer

ingress = next(
    (d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "axle-ingress-hub-gateway-control-api"),
    None,
)
assert ingress is not None, "hub gateway ingress NetworkPolicy missing"
assert ingress["metadata"]["namespace"] == "hub", ingress["metadata"]
assert ingress["spec"]["podSelector"]["matchLabels"] == {"axle.dev/component": "gateway"}, ingress["spec"]["podSelector"]
assert ingress["spec"]["policyTypes"] == ["Ingress"], ingress["spec"]["policyTypes"]
in_rule = ingress["spec"]["ingress"][0]
assert in_rule["ports"] == [{"port": 3737, "protocol": "TCP"}], in_rule["ports"]
src = in_rule["from"][0]
assert src["namespaceSelector"]["matchLabels"]["kubernetes.io/metadata.name"] == "platform", src
assert src["podSelector"]["matchLabels"] == {"app.kubernetes.io/name": "control-api"}, src

# The rendered Secret must not carry a token value.
for d in docs:
    if d["kind"] == "Secret":
        raise AssertionError(f"chart rendered a Secret: {d['metadata']['name']}")
print("codingGateway enabled contract ok")
PY

# Azure Key Vault names replace underscores; the Control API still mounts HUB_GATEWAY_TOKEN.
render "${base[@]}" \
  --set controlApi.codingGateway.enabled=true \
  --set cloud.provider=azure \
  --set-string 'controlApi.db.sslCa=-----BEGIN CERTIFICATE-----' \
  --set cloud.azure.platformVaultUrl=https://kv-demo-platform.vault.example.com \
  --set cloud.azure.tenantId=00000000-0000-0000-0000-000000000000 \
  --set cloud.azure.keyVaultPrefix=demo \
  --set cloud.azure.externalSecretsClientId=22222222-2222-2222-2222-222222222222 \
  --set cloud.azure.controlApiClientId=33333333-3333-3333-3333-333333333333 \
  --set cloud.azure.clientIds.llmProxy=44444444-4444-4444-4444-444444444444 \
  > "$out_azure"
assert_grep 'key: "platform--hub-agents--GATEWAY-AUTH-TOKEN"' "$out_azure" "azure remoteRef uses the Key Vault dash name"
assert_grep 'secretKey: HUB_GATEWAY_TOKEN' "$out_azure" "azure ExternalSecret still writes HUB_GATEWAY_TOKEN"

# Enabling the flag without the Control API must not open the path.
render --set controlApi.codingGateway.enabled=true > "$out_off"
assert_not_grep 'HUB_GATEWAY_TOKEN' "$out_off" "codingGateway without controlApi.enabled renders no token"
assert_not_grep 'ingress-hub-gateway-control-api' "$out_off" "codingGateway without controlApi.enabled renders no gateway ingress"

pass
