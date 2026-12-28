#!/usr/bin/env bash
# Identity provider (plan unit A2): cloud.provider=azure (or its alias secrets.provider=azure) binds the sidecar,
# gateway (hub mode), pulse and external-secrets ServiceAccounts to Entra user-assigned identities, labels every
# pod that runs as one with azure.workload.identity/use, sets AXLE_CLOUD_PROVIDER=azure, and renders no Google
# identity at all: no GKE annotation, no external_account credential ConfigMap/volume/env, no metadata-server
# egress, no metadata hosts in NO_PROXY; the tenant egress proxy admits login.microsoftonline.com.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
common=(--set tenant.slug=acme-law --set tenant.hostname=example.test --set pulse.enabled=true --set pulse.identity.enabled=true \
  --set secrets.cluster.name=axle --set secrets.cluster.location=us-central1 --set secrets.cluster.projectId=example-project \
  --set sidecar.identity.workloadPool=example-project.svc.id.goog --set 'network.apiServer.cidrs[0]=198.51.100.0/28' \
  --set egress.proxy.enabled=true --set 'egress.allowlist[0].class=microsoft-teams' --set 'egress.allowlist[0].hosts[0]=.botframework.com')
azure=(--set secrets.azure.vaultUrl=https://kv-ax1-t-0123abcd.vault.azure.net \
  --set secrets.azure.tenantId=00000000-0000-0000-0000-000000000000 --set secrets.azure.clientId=11111111-1111-1111-1111-111111111111 \
  --set tenant.azure.clientId=22222222-2222-2222-2222-222222222222 --set tenant.azure.pulseClientId=33333333-3333-3333-3333-333333333333)

# gcp: the Google identity renders as before and nothing azure appears.
out="$tmp/gcp.yaml"
render "${common[@]}" --set tenant.gsaEmail=acme@example-project.iam.gserviceaccount.com > "$out"
assert_not_grep '^ *azure\.workload\.identity/|^ *- name: AXLE_CLOUD_PROVIDER|dstdomain login\.microsoftonline\.com' "$out" "nothing azure on gcp"
assert_grep 'name: sidecar-gcp-credential' "$out" "sidecar credential on gcp"
assert_grep '169\.254\.169\.254' "$out" "metadata server rules on gcp"

check() { # $1 rendered file, $2 label
python3 - "$1" "$2" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
text = open(sys.argv[1]).read()
label = sys.argv[2]
assert "iam.gke.io" not in text, f"{label}: GKE annotation on azure"
lines = [l for l in text.splitlines() if not l.startswith("    ")]
assert not any("169.254.169.254" in l or "metadata.google.internal" in l for l in lines), f"{label}: metadata server still referenced"
assert not any("GOOGLE_APPLICATION_CREDENTIALS" in l or "external_account" in l for l in text.splitlines()), f"{label}: Google credential rendered"
assert not any("gcp-identity" in l or "gcp-credential" in l for l in text.splitlines()), f"{label}: gcp credential ConfigMap/volume rendered"
sa = {d["metadata"]["name"]: d["metadata"].get("annotations", {}) for d in docs if d["kind"] == "ServiceAccount"}
for name, cid in [("sidecar", "2222"), ("pulse", "3333"), ("external-secrets", "1111")]:
    assert sa[name]["azure.workload.identity/client-id"].startswith(cid), (label, name, sa[name])
    assert sa[name]["azure.workload.identity/tenant-id"] == "00000000-0000-0000-0000-000000000000", (label, name, sa[name])
assert "azure.workload.identity/client-id" not in sa["gateway"], f"{label}: the spoke gateway SA has no cloud identity"
store = next(d for d in docs if d["kind"] == "SecretStore")
assert "azurekv" in store["spec"]["provider"], f"{label}: SecretStore not on Key Vault"
deps = {d["metadata"]["name"]: d["spec"]["template"] for d in docs if d["kind"] == "Deployment"}
pods = {"gateway": deps["gateway"], "pulse": deps["pulse"]}
for name, tpl in pods.items():
    assert tpl["metadata"]["labels"].get("azure.workload.identity/use") == "true", (label, name, tpl["metadata"]["labels"])
envs = {}
for name, tpl in pods.items():
    for c in tpl["spec"].get("containers", []) + tpl["spec"].get("initContainers", []):
        envs[(name, c["name"])] = {e["name"]: e.get("value") for e in c.get("env", [])}
assert envs[("gateway", "sidecar")]["AXLE_CLOUD_PROVIDER"] == "azure", envs[("gateway", "sidecar")]
assert "AXLE_CLOUD_PROVIDER" not in envs[("gateway", "gateway")], "the gateway container has no cloud identity"
assert envs[("pulse", "pulse")]["AXLE_CLOUD_PROVIDER"] == "azure" and envs[("pulse", "pulse")]["PULSE_IDENTITY_MODE"] == "workload-identity", envs[("pulse", "pulse")]
gw = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "gateway-env")
assert gw["data"]["NO_PROXY"] == "localhost,127.0.0.1,.svc,.svc.cluster.local,.platform", gw["data"]["NO_PROXY"]
squid = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "egress-proxy")["data"]["squid.conf"]
assert "acl allowlist dstdomain login.microsoftonline.com" in squid, "token endpoint missing from the proxy allowlist"
assert "acl allowlist dstdomain .botframework.com" in squid
print(f"{label}: azure identity render ok")
PY
}

out="$tmp/azure.yaml"
render "${common[@]}" "${azure[@]}" --set cloud.provider=azure > "$out"
check "$out" "cloud.provider=azure"
out="$tmp/alias.yaml"
render "${common[@]}" "${azure[@]}" --set secrets.provider=azure > "$out"
check "$out" "secrets.provider=azure (alias)"
# cloud.provider wins over the alias.
render "${common[@]}" --set secrets.provider=azure --set cloud.provider=gcp --set tenant.gsaEmail=acme@example-project.iam.gserviceaccount.com > "$tmp/override.yaml"
assert_not_grep '^ *azure\.workload\.identity/' "$tmp/override.yaml" "cloud.provider=gcp overrides secrets.provider=azure"

# Hub mode: the gateway SA carries the sidecar identity, the pulse SA its own.
out="$tmp/hub.yaml"
render --set tenant.slug=hub --set hub.enabled=true --set cloud.provider=azure "${azure[@]}" \
  --set pulse.enabled=true --set pulse.profile=hub --set pulse.hostname=pulse.example.test \
  --set pulse.secrets.controlApiRemoteKey=CONTROL_API_TOKEN_PULSE --set pulse.config.realm=hub \
  --set pulse.config.adminGroup=hub-admins --set pulse.config.viewerGroup=hub-viewers > "$out"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
sa = {d["metadata"]["name"]: d["metadata"].get("annotations", {}) for d in docs if d["kind"] == "ServiceAccount"}
assert sa["gateway"]["azure.workload.identity/client-id"].startswith("2222"), sa["gateway"]
assert sa["pulse"]["azure.workload.identity/client-id"].startswith("3333"), sa["pulse"]
assert "iam.gke.io" not in open(sys.argv[1]).read()
gw = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
assert gw["spec"]["template"]["metadata"]["labels"]["azure.workload.identity/use"] == "true"
print("hub mode ok")
PY

# Missing values name themselves; an unknown provider fails.
if render "${common[@]}" "${azure[@]}" --set cloud.provider=azure --set tenant.azure.clientId= >/dev/null 2>"$tmp/err"; then fail "rendered without tenant.azure.clientId"; fi
grep -q "tenant.azure.clientId is required" "$tmp/err" || fail "missing sidecar client id should name the value"
if render "${common[@]}" "${azure[@]}" --set cloud.provider=azure --set tenant.azure.pulseClientId= >/dev/null 2>"$tmp/err"; then fail "rendered without tenant.azure.pulseClientId"; fi
grep -q "tenant.azure.pulseClientId is required" "$tmp/err" || fail "missing pulse client id should name the value"
! render --set cloud.provider=aws >/dev/null 2>&1 || fail "schema accepted an unknown cloud.provider"
! render --set tenant.azure.bogus=1 >/dev/null 2>&1 || fail "schema accepted an unknown tenant.azure key"
pass
