#!/usr/bin/env bash
# Secrets provider (plan unit A1): secrets.provider=azure renders an azurekv SecretStore on the tenant vault, in-vault
# remoteRef keys (slug dropped, KEY with dashes) and Entra workload-identity annotations on the external-secrets KSA;
# the default stays Secret Manager with tenant--<slug>--<KEY> keys.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
common=(--set tenant.hostname=example.test --set tenant.slug=acme-law)

out="$tmp/gcp.yaml"
render "${common[@]}" > "$out"
assert_grep '^    gcpsm:$' "$out" "default provider is gcpsm"
assert_not_grep 'azurekv' "$out" "no azurekv by default"
assert_grep 'key: tenant--acme-law--LLM_PROXY_KEY$' "$out" "gcp remoteRef keeps the logical name"

out="$tmp/azure.yaml"
render "${common[@]}" --set secrets.provider=azure --set secrets.azure.vaultUrl=https://kv-ax1-t-0123abcd.vault.azure.net \
  --set secrets.azure.tenantId=00000000-0000-0000-0000-000000000000 --set secrets.azure.clientId=11111111-1111-1111-1111-111111111111 \
  --set tenant.azure.clientId=22222222-2222-2222-2222-222222222222 > "$out"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
store = next(d for d in docs if d["kind"] == "SecretStore")
assert "azurekv" in store["spec"]["provider"] and "gcpsm" not in store["spec"]["provider"], store["spec"]["provider"]
kv = store["spec"]["provider"]["azurekv"]
assert kv["authType"] == "WorkloadIdentity" and kv["vaultUrl"] == "https://kv-ax1-t-0123abcd.vault.azure.net" and kv["serviceAccountRef"]["name"] == "external-secrets", kv
es = next(d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "gateway-tokens")
keys = sorted(x["remoteRef"]["key"] for x in es["spec"]["data"])
assert keys == ["tenant--CONTROL-API-TOKEN", "tenant--GATEWAY-AUTH-TOKEN", "tenant--LLM-PROXY-KEY", "tenant--MCP-TOKEN"], keys
assert all("acme-law" not in k and "_" not in k for k in keys), "in-vault names carry no slug and no underscore"
sa = next(d for d in docs if d["kind"] == "ServiceAccount" and d["metadata"]["name"] == "external-secrets")
ann = sa["metadata"]["annotations"]
assert ann["azure.workload.identity/client-id"] == "11111111-1111-1111-1111-111111111111" and ann["azure.workload.identity/tenant-id"] == "00000000-0000-0000-0000-000000000000", ann
assert "iam.gke.io/gcp-service-account" not in ann, "no GCP annotation on azure"
PY
# missing vault URL fails the render
if render "${common[@]}" --set secrets.provider=azure --set secrets.azure.tenantId=t --set secrets.azure.clientId=c --set tenant.azure.clientId=s >/dev/null 2>"$tmp/err"; then
  fail "render succeeded without secrets.azure.vaultUrl"
fi
grep -q "secrets.azure.vaultUrl is required" "$tmp/err" || fail "missing vaultUrl should name the value"
pass
