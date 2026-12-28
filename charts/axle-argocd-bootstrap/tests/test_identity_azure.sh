#!/usr/bin/env bash
# Identity provider (plan unit A2): on cloud.provider=azure the registry credential refresher binds to a
# user-assigned identity (Entra annotations, pod label), mints a management-scope token with the projected
# assertion, exchanges it at the registry's /oauth2/exchange for a refresh token and writes it with the ACR
# token username; on gcp nothing changes.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); trap 'rm -f "$out"' EXIT
render --set registryCredentialRefresher.gsaEmail=argocd@example-project.iam.gserviceaccount.com > "$out"
assert_not_grep 'azure' "$out" "nothing azure on gcp"
assert_grep 'iam.gke.io/gcp-service-account: "argocd@example-project.iam.gserviceaccount.com"' "$out" "gcp annotation"

azure=(--set cloud.provider=azure --set registryCredentialRefresher.azure.clientId=11111111-1111-1111-1111-111111111111 \
  --set registryCredentialRefresher.azure.tenantId=00000000-0000-0000-0000-000000000000 --set registryCredentialRefresher.azure.registry=example.azurecr.io \
  --set edgeControllers.certManager.clientId=33333333-3333-3333-3333-333333333333 --set edgeControllers.albController.clientId=44444444-4444-4444-4444-444444444444)
render "${azure[@]}" > "$out"
assert_not_grep 'iam.gke.io|METADATA_URL|metadata.google.internal' "$out" "no Google identity on azure"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
sa = next(d for d in docs if d["kind"] == "ServiceAccount")
ann = sa["metadata"]["annotations"]
assert ann["azure.workload.identity/client-id"] == "11111111-1111-1111-1111-111111111111" and ann["azure.workload.identity/tenant-id"] == "00000000-0000-0000-0000-000000000000", ann
cj = next(d for d in docs if d["kind"] == "CronJob")
tpl = cj["spec"]["jobTemplate"]["spec"]["template"]
assert tpl["metadata"]["labels"]["azure.workload.identity/use"] == "true"
c = tpl["spec"]["containers"][0]
env = {e["name"]: e["value"] for e in c["env"]}
assert env["AXLE_CLOUD_PROVIDER"] == "azure" and env["REGISTRY"] == "example.azurecr.io" and env["ACR_TOKEN_USER"] == "00000000-0000-0000-0000-000000000000", env
script = c["args"][0]
for needle in ["scope=https%%3A%%2F%%2Fmanagement.azure.com%%2F.default", "client_assertion=", "$AZURE_FEDERATED_TOKEN_FILE", "/oauth2/v2.0/token",
               'https://$REGISTRY/oauth2/exchange', "grant_type=access_token&service=", '"refresh_token"', '"username":"%s","password":"%s"']:
    assert needle in script, needle
assert "Metadata-Flavor" not in script
assert c["securityContext"]["readOnlyRootFilesystem"] is True
print("azure refresher ok")
PY
if render --set cloud.provider=azure --set registryCredentialRefresher.azure.clientId=c --set registryCredentialRefresher.azure.tenantId=t >/dev/null 2>"$out"; then fail "rendered without azure.registry"; fi
grep -q "registryCredentialRefresher.azure.registry is required" "$out" || fail "missing registry should name the value"
if render --set cloud.provider=azure --set registryCredentialRefresher.azure.registry=example.azurecr.io >/dev/null 2>"$out"; then fail "rendered without azure.clientId"; fi
grep -q "registryCredentialRefresher.azure.clientId is required" "$out" || fail "missing client id should name the value"
pass
