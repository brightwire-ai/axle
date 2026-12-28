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
extra=(--set mail.enabled=true --set mail.fromKey=PLANKA_MAIL_FROM)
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
# Hub boards (card H01, fleet bootstrap/values/hub-boards.yaml): the platform ClusterSecretStore with a platform--
# prefix and the platform mail relay names; on azure both are in-vault names in the platform vault.
render_hub() { "${HELM}" template test-release "${CHART_DIR}" -f "${CHART_DIR}/tests/values-hub.yaml" --set mail.enabled=true "$@"; }
render_hub > "$tmp/hub-gcp.yaml"
render_hub "${az[@]}" > "$tmp/hub-gcp-az.yaml"
cmp -s "$tmp/hub-gcp.yaml" "$tmp/hub-gcp-az.yaml" || fail "azure values must not change the hub gcp render"
render_hub "${dbca[@]}" --set cloud.provider=azure "${az[@]}" > "$tmp/hub-azure.yaml"
check "$tmp/hub-gcp.yaml" "$tmp/hub-azure.yaml" 'platform--(boards|mail)--[A-Z][A-Z0-9_]*' platform-store -
assert_grep 'key: platform--boards--PLANKA-DB-PASSWORD$' "$tmp/hub-azure.yaml" "hub db password in-vault name"
assert_grep 'key: platform--mail--SMTP-HOST$' "$tmp/hub-azure.yaml" "platform mail relay in-vault name"
# Plan unit A1c: on azure the hooks that read or write int--planka--<slug>--* keys get the vault URL instead of a GCP
# project, and with identities.serviceAccount they run as its own KSA (the hub boards' writer), rendered here with
# its Entra identity; without it they keep the hook / module KSA.
PRIV='[{"name":"Coaching","private":true,"owner":"coach-one","humans":["owner@example.com"]}]'
hooks=(--set identities.enabled=true --set 'identities.personas={main,coach-one}' --set projects.enabled=true
  --set-json "projects.items=$PRIV" --set humanAdmins.enabled=true --set 'humanAdmins.humans[0].email=owner@example.com'
  --set humanAdmins.apiKeys=true)
render_hub() { "${HELM}" template test-release "${CHART_DIR}" -f "${CHART_DIR}/tests/values-hub.yaml" "$@"; }
render_hub "${hooks[@]}" "${dbca[@]}" --set cloud.provider=azure "${az[@]}" \
  --set identities.serviceAccount.name=hub-boards-secrets --set identities.serviceAccount.azureClientId=33333333-3333-3333-3333-333333333333 > "$tmp/hooks-azure.yaml"
python3 - "$tmp/hooks-azure.yaml" "$vault" <<'PY' || fail "secret hooks on azure"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
sa = next(d for d in docs if d["kind"] == "ServiceAccount" and d["metadata"]["name"] == "hub-boards-secrets")
ann = sa["metadata"]["annotations"]
assert ann["azure.workload.identity/client-id"] == "33333333-3333-3333-3333-333333333333" and ann["azure.workload.identity/tenant-id"] == "00000000-0000-0000-0000-000000000000", ann
jobs = {d["metadata"]["name"]: d["spec"]["template"] for d in docs if d["kind"] == "Job"}
for name in ("module-planka-identities", "module-planka-projects", "module-planka-human-admins"):
    t = jobs[name]
    assert t["spec"]["serviceAccountName"] == "hub-boards-secrets", (name, t["spec"]["serviceAccountName"])
    assert t["metadata"]["labels"].get("azure.workload.identity/use") == "true", name
    env = {e["name"]: e.get("value") for e in t["spec"]["containers"][0]["env"]}
    assert env.get("AXLE_KEYVAULT_URL") == sys.argv[2] and "SECRETS_PROJECT_ID" not in env, (name, env)
    assert env.get("AXLE_CLOUD_PROVIDER") == "azure", name
backup = [n for n in jobs if "backup" in n]
assert all(jobs[n]["spec"]["serviceAccountName"] != "hub-boards-secrets" for n in backup), "only the secret hooks use the writer KSA"
PY
render_hub "${hooks[@]}" --set secrets.projectId=example-project > "$tmp/hooks-gcp.yaml"
python3 - "$tmp/hooks-gcp.yaml" <<'PY' || fail "gcp secret hooks unchanged"
import sys, yaml
for d in (d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Job"):
    t = d["spec"]["template"]["spec"]; env = {e["name"]: e.get("value") for e in t["containers"][0].get("env", [])}
    assert "AXLE_KEYVAULT_URL" not in env and t["serviceAccountName"] != "hub-boards-secrets", d["metadata"]["name"]
    if d["metadata"]["name"] in ("module-planka-identities", "module-planka-human-admins", "module-planka-projects"):
        assert env.get("SECRETS_PROJECT_ID") == "example-project", d["metadata"]["name"]
PY
render_hub "${hooks[@]}" --set secrets.projectId=example-project --set identities.serviceAccount.name=x \
  --set identities.serviceAccount.azureClientId=y > "$tmp/hooks-gcp-sa.yaml"
assert_eq "$(grep -c '^kind: ServiceAccount$' "$tmp/hooks-gcp-sa.yaml")" "$(grep -c '^kind: ServiceAccount$' "$tmp/hooks-gcp.yaml")" "no writer KSA rendered on gcp"
if render_hub "${hooks[@]}" "${dbca[@]}" --set cloud.provider=azure --set tenant.azure.clientId=c --set secrets.azure.tenantId=t >/dev/null 2>"$tmp/err"; then
  fail "secret hooks rendered on azure without secrets.azure.vaultUrl"
fi
grep -q "secrets.azure.vaultUrl is required when .* on azure" "$tmp/err" || { cat "$tmp/err"; fail "missing vault URL should name the value"; }
pass
