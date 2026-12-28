#!/usr/bin/env bash
# Secrets provider (plan unit A1): cloud.provider=azure renders the platform ClusterSecretStore on Key Vault, in-vault
# remoteRef keys (KEY with dashes) and the Control API with AXLE_CLOUD_PROVIDER=azure, the workload-identity pod
# label and SA annotations, and no GCP_PROJECT; the default stays Secret Manager.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
capi=(--set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 \
  --set 'controlApi.tenants[0].slug=alpha' --set 'controlApi.tenants[0].profile=lite')
# Plan unit A5: on azure the Control API verifies its database certificate, so the azure renders carry a CA bundle.
dbca=(--set-string 'controlApi.db.sslCa=-----BEGIN CERTIFICATE-----')

out="$tmp/gcp.yaml"
render "${capi[@]}" --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com > "$out"
assert_grep '^    gcpsm:$' "$out" "default platform store is gcpsm"
assert_grep 'key: "platform--keycloak--DB_PASSWORD"' "$out" "gcp remoteRef keeps the logical name"
assert_grep 'value: "gcp"' "$out" "AXLE_CLOUD_PROVIDER=gcp by default"

out="$tmp/azure.yaml"
render "${capi[@]}" "${dbca[@]}" --set cloud.provider=azure --set cloud.azure.platformVaultUrl=https://kv-ax1-platform.vault.azure.net \
  --set cloud.azure.tenantId=00000000-0000-0000-0000-000000000000 --set cloud.azure.keyVaultPrefix=ax1 \
  --set cloud.azure.externalSecretsClientId=22222222-2222-2222-2222-222222222222 --set cloud.azure.controlApiClientId=33333333-3333-3333-3333-333333333333 \
  --set cloud.azure.clientIds.llmProxy=44444444-4444-4444-4444-444444444444 > "$out"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
store = next(d for d in docs if d["kind"] == "ClusterSecretStore")
kv = store["spec"]["provider"]["azurekv"]
assert "gcpsm" not in store["spec"]["provider"]
assert kv["authType"] == "WorkloadIdentity" and kv["vaultUrl"] == "https://kv-ax1-platform.vault.azure.net" and kv["serviceAccountRef"] == {"name": "external-secrets", "namespace": "external-secrets"}, kv
keys = [x["remoteRef"]["key"] for d in docs if d["kind"] == "ExternalSecret" for x in d["spec"].get("data", [])]
assert "platform--keycloak--DB-PASSWORD" in keys, keys
assert all("_" not in k for k in keys if k.startswith("platform--")), [k for k in keys if "_" in k]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
tpl = dep["spec"]["template"]
assert tpl["metadata"]["labels"]["azure.workload.identity/use"] == "true"
env = {e["name"]: e.get("value") for c in tpl["spec"]["containers"] if c["name"] == "control-api" for e in c["env"]}
assert env["AXLE_CLOUD_PROVIDER"] == "azure" and env["AXLE_KEYVAULT_PREFIX"] == "ax1" and env["AZURE_KEYVAULT_DOMAIN"] == "vault.azure.net", env
assert "GCP_PROJECT" not in env, "GCP_PROJECT must not render on azure"
assert env["AUDIT_BUCKET_TEMPLATE"] == "", env["AUDIT_BUCKET_TEMPLATE"]
assert "AUDIT_HUB_BUCKET" not in env, "no hub audit bucket unless controlApi.audit.hubBucket is set"
sa = next(d for d in docs if d["kind"] == "ServiceAccount" and d["metadata"]["name"] == dep["spec"]["template"]["spec"]["serviceAccountName"])
ann = sa["metadata"]["annotations"]
assert ann["azure.workload.identity/client-id"] == "33333333-3333-3333-3333-333333333333" and ann["azure.workload.identity/tenant-id"] == "00000000-0000-0000-0000-000000000000", ann
assert "iam.gke.io/gcp-service-account" not in ann
PY
# U17: the hub's own audit events go to the hub container (controlApi.audit.hubBucket -> AUDIT_HUB_BUCKET).
render "${capi[@]}" "${dbca[@]}" --set cloud.provider=azure --set cloud.azure.platformVaultUrl=https://kv-ax1-platform.vault.azure.net \
  --set cloud.azure.tenantId=t --set cloud.azure.keyVaultPrefix=ax1 --set cloud.azure.controlApiClientId=c --set cloud.azure.clientIds.llmProxy=l \
  --set 'controlApi.audit.bucketTemplate=az://stax1/{slug}-audit' --set controlApi.audit.hubBucket=az://stax1/audit > "$tmp/audit.yaml"
assert_grep 'value: "az://stax1/audit"' "$tmp/audit.yaml" "AUDIT_HUB_BUCKET renders from controlApi.audit.hubBucket"
assert_grep 'name: AUDIT_HUB_BUCKET' "$tmp/audit.yaml" "AUDIT_HUB_BUCKET env"
if render "${capi[@]}" "${dbca[@]}" --set cloud.provider=azure --set cloud.azure.tenantId=t --set cloud.azure.keyVaultPrefix=ax1 --set cloud.azure.controlApiClientId=c --set cloud.azure.clientIds.llmProxy=l >/dev/null 2>"$tmp/err"; then
  fail "render succeeded without cloud.azure.platformVaultUrl"
fi
grep -q "platformVaultUrl is required" "$tmp/err" || fail "missing platformVaultUrl should name the value"
# Plan unit A1b: mail inbound reads each tenant's hooks token and sender allowlist from the tenant vault, which the
# platform ClusterSecretStore cannot reach on azure: one SecretStore per tenant on that tenant's vault as KSA
# mail-inbound (kv-<prefix>-t-<first 8 hex of sha1(slug)>, names.js), in-vault keys; gcp keeps the ClusterSecretStore.
mi=(--set mail.inbound.enabled=true --set domain=example.com \
  --set mail.inbound.image=registry.example.com/axle/mail-inbound@sha256:5555555555555555555555555555555555555555555555555555555555555555 \
  --set 'mail.inbound.tenants[0]=alpha' --set 'mail.inbound.tenants[1]=beta-co')
out="$tmp/mi-gcp.yaml"
render "${mi[@]}" > "$out"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
assert not [d for d in docs if d["kind"] == "SecretStore" and d["metadata"]["name"].startswith("mail-inbound")], "no tenant store on gcp"
es = {d["metadata"]["name"]: d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"].startswith("mail-inbound-tenant-")}
assert sorted(es) == ["mail-inbound-tenant-alpha", "mail-inbound-tenant-alpha-senders", "mail-inbound-tenant-beta-co", "mail-inbound-tenant-beta-co-senders"], sorted(es)
for d in es.values():
    assert d["spec"]["secretStoreRef"]["kind"] == "ClusterSecretStore", d["metadata"]["name"]
assert es["mail-inbound-tenant-beta-co"]["spec"]["data"][0]["remoteRef"]["key"] == "tenant--beta-co--GATEWAY_HOOKS_TOKEN"
PY
out="$tmp/mi-azure.yaml"
render "${mi[@]}" --set cloud.provider=azure --set cloud.azure.platformVaultUrl=https://kv-ax1-platform.vault.azure.net \
  --set cloud.azure.tenantId=00000000-0000-0000-0000-000000000000 --set cloud.azure.keyVaultPrefix=ax1 \
  --set cloud.azure.externalSecretsClientId=22222222-2222-2222-2222-222222222222 \
  --set cloud.azure.clientIds.llmProxy=44444444-4444-4444-4444-444444444444 \
  --set cloud.azure.clientIds.mailInbound=55555555-5555-5555-5555-555555555555 > "$out"
python3 - "$out" <<'PY'
import hashlib, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
stores = {d["metadata"]["name"]: d for d in docs if d["kind"] == "SecretStore" and d["metadata"]["name"].startswith("mail-inbound")}
assert sorted(stores) == ["mail-inbound-alpha", "mail-inbound-beta-co"], sorted(stores)
for slug in ("alpha", "beta-co"):
    kv = stores[f"mail-inbound-{slug}"]["spec"]["provider"]
    assert set(kv) == {"azurekv"}, kv
    want = f"https://kv-ax1-t-{hashlib.sha1(slug.encode()).hexdigest()[:8]}.vault.azure.net"
    assert kv["azurekv"] == {"authType": "WorkloadIdentity", "vaultUrl": want, "serviceAccountRef": {"name": "mail-inbound"}}, kv
    for es_name, key in ((f"mail-inbound-tenant-{slug}", "tenant--GATEWAY-HOOKS-TOKEN"), (f"mail-inbound-tenant-{slug}-senders", "tenant--MAIL-ALLOWED-SENDERS")):
        es = next(d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == es_name)
        assert es["spec"]["secretStoreRef"] == {"kind": "SecretStore", "name": f"mail-inbound-{slug}"}, es["spec"]["secretStoreRef"]
        assert es["spec"]["data"][0]["remoteRef"]["key"] == key, es["spec"]["data"]
# The provider signing key stays a platform secret behind the platform ClusterSecretStore.
sig = next(d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "mail-inbound-signing")
assert sig["spec"]["secretStoreRef"]["kind"] == "ClusterSecretStore" and "_" not in sig["spec"]["data"][0]["remoteRef"]["key"], sig["spec"]
print("azure: mail-inbound stores", ", ".join(f"{n} -> {s['spec']['provider']['azurekv']['vaultUrl']}" for n, s in sorted(stores.items())))
PY
if render "${mi[@]}" --set cloud.provider=azure --set cloud.azure.platformVaultUrl=https://kv-ax1-platform.vault.azure.net \
  --set cloud.azure.tenantId=t --set cloud.azure.clientIds.llmProxy=l --set cloud.azure.clientIds.mailInbound=m >/dev/null 2>"$tmp/err"; then
  fail "mail inbound tenant stores rendered without cloud.azure.keyVaultPrefix"
fi
grep -q "keyVaultPrefix is required" "$tmp/err" || fail "missing keyVaultPrefix should name the value"
pass
