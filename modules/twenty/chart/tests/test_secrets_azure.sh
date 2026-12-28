#!/usr/bin/env bash
# Secrets provider (plan unit A1b): on azure every remoteRef key the module reads from the tenant store is the Key
# Vault in-vault name (module.kvName, the axle-spoke.kvName rule: slug dropped, KEY with dashes) and that store, the
# spoke's SecretStore of the same name, renders azurekv on the tenant vault; the hub hand-off store stays the
# kubernetes provider with unchanged Secret names. The gcp render does not change when the azure values are set.
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
vault=https://kv-ax1-t-0123abcd.vault.azure.net
az=(--set secrets.azure.vaultUrl="$vault" --set secrets.azure.tenantId=00000000-0000-0000-0000-000000000000
  --set secrets.azure.clientId=22222222-2222-2222-2222-222222222222 --set tenant.azure.clientId=11111111-1111-1111-1111-111111111111)
# Optional ExternalSecrets switched on so every remoteRef the chart can render is covered.
extra=(--set twenty.auth.google.enabled=true --set twenty.auth.microsoft.enabled=true --set mail.enabled=true --set mail.fromKey=TWENTY_MAIL_FROM)
# Plan unit A5: on azure every database client verifies TLS, so the azure renders carry a CA bundle.
dbca=(--set-string 'database.sslCa=-----BEGIN CERTIFICATE-----')
# check <gcp.yaml> <azure.yaml> <gcp key regex> <store name> <spoke render or ->
check() {
python3 - "$@" "$vault" <<'PY'
import re, sys, yaml
gcp_path, az_path, gcp_re, store, spoke_path, vault = sys.argv[1:7]
load = lambda p: [d for d in yaml.safe_load_all(open(p)) if d]
def kv(n):  # axle-spoke.kvName / services/control-api/src/cloud/names.js keyVaultSecretName
    n = re.sub(r"^tenant--[a-z0-9-]+--", "tenant--", n)
    n = re.sub(r"^int--([a-z0-9-]+)--[a-z0-9-]+--", r"int--\1--", n)
    return n.replace("_", "-")
def refs(docs):
    out = {}
    for d in docs:
        if d["kind"] != "ExternalSecret":
            continue
        default = d["spec"]["secretStoreRef"]["name"]
        for x in d["spec"].get("data") or []:
            s = ((x.get("sourceRef") or {}).get("storeRef") or {}).get("name", default)
            out[(d["metadata"]["name"], x["secretKey"])] = (s, x["remoteRef"]["key"])
    return out
gcp, az = load(gcp_path), load(az_path)
g, a = refs(gcp), refs(az)
assert g.keys() == a.keys(), ("same ExternalSecret data on both clouds", sorted(set(g) ^ set(a)))
cloud = sorted(k for k, (s, _) in g.items() if s == store)
assert cloud, f"no ExternalSecret reads store {store}"
for k, (gs, gk) in g.items():
    s, ak = a[k]
    assert s == gs, ("store", k, gs, s)
    if s == store:
        assert re.fullmatch(gcp_re, gk), ("gcp keeps the logical name", k, gk)
        assert ak == kv(gk), ("azure renders the in-vault name", k, gk, ak)
        assert re.fullmatch(r"[0-9a-zA-Z-]{1,127}", ak) and "--alpha--" not in ak, ("Key Vault name", k, ak)
    else:
        assert ak == gk, ("hand-off keys are Kubernetes Secret names, unchanged", k, gk, ak)
for d in az:
    if d["kind"] in ("SecretStore", "ClusterSecretStore"):
        assert set(d["spec"]["provider"]) == {"kubernetes"}, ("the module renders no cloud store", d["metadata"]["name"])
if spoke_path != "-":
    st = [d for d in load(spoke_path) if d["kind"] == "SecretStore" and d["metadata"]["name"] == store]
    assert len(st) == 1, f"the spoke renders SecretStore {store}"
    p = st[0]["spec"]["provider"]
    assert set(p) == {"azurekv"} and p["azurekv"]["authType"] == "WorkloadIdentity" and p["azurekv"]["vaultUrl"] == vault, p
print(f"azure: {len(cloud)} in-vault keys from {store}, e.g. {a[cloud[0]][1]}")
PY
}

render "${extra[@]}" > "$tmp/gcp.yaml"
render "${extra[@]}" "${az[@]}" > "$tmp/gcp-az.yaml"
cmp -s "$tmp/gcp.yaml" "$tmp/gcp-az.yaml" || fail "azure values must not change the gcp render"
assert_not_grep 'azurekv|gcpsm' "$tmp/gcp.yaml" "the module renders no cloud store"
render "${extra[@]}" "${dbca[@]}" --set cloud.provider=azure "${az[@]}" > "$tmp/azure.yaml"
"${HELM}" template spoke "${REPO_DIR}/charts/axle-spoke" --set tenant.hostname=example.test --set tenant.slug=alpha \
  --set secrets.provider=azure "${az[@]}" > "$tmp/spoke.yaml"
check "$tmp/gcp.yaml" "$tmp/azure.yaml" 'tenant--alpha--[A-Z][A-Z0-9_]*' gcp-secret-manager "$tmp/spoke.yaml"
pass
