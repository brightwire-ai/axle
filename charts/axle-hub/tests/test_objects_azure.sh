#!/usr/bin/env bash
# Object storage (plan unit A3): the chat restore hook ships axle-objects.sh next to identity-token.sh, accepts an
# az:// restore object, and on azure its egress takes chat.hooks.network.azureApisCidrs (Entra + Blob endpoint)
# instead of the Google APIs range; the gcp render keeps the Google range.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
FQDN=pg-ax1-hub.postgres.database.azure.com
printf -- '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n' > "$tmp/ca.pem"
chat=(--set chat.enabled=true --set chat.hooks.serviceAccountName=gateway
  --set chat.hooks.image=registry.example.com/axle/module-tools@sha256:1111111111111111111111111111111111111111111111111111111111111111
  --set controlApi.enabled=true --set 'controlApi.tenants[0].slug=alpha'
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111)
azure=(--set cloud.provider=azure --set cloud.azure.platformVaultUrl=https://kv-ax1-platform.vault.azure.net
  --set cloud.azure.tenantId=00000000-0000-0000-0000-000000000000 --set cloud.azure.keyVaultPrefix=ax1
  --set cloud.azure.externalSecretsClientId=22222222-2222-2222-2222-222222222222 --set cloud.azure.controlApiClientId=33333333-3333-3333-3333-333333333333
  --set cloud.azure.clientIds.llmProxy=44444444-4444-4444-4444-444444444444
  --set chat.database.host="$FQDN" --set 'chat.database.cidrs={10.40.16.0/24}' --set controlApi.db.host="$FQDN"
  --set-file chat.database.sslCa="$tmp/ca.pem" --set-file controlApi.db.sslCa="$tmp/ca.pem")

hook_cidrs() {
python3 - "$1" <<'PY'
import sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "NetworkPolicy" and d["metadata"]["name"].endswith("-hooks"):
        for rule in d["spec"].get("egress") or []:
            for to in rule.get("to") or []:
                if "ipBlock" in to: print(to["ipBlock"]["cidr"])
PY
}

render "${chat[@]}" --set chat.restore.fromObject=gs://example-bucket/chat.sql.gz --set chat.database.host=10.0.0.5 --set controlApi.db.host=10.0.0.5 > "$tmp/gcp.yaml"
hook_cidrs "$tmp/gcp.yaml" | grep -qx '199.36.153.4/30' || fail "gcp: chat hooks lost the Google APIs range"

obj=az://stax1hub/hub-backups/chat/chat.sql.gz
render "${chat[@]}" "${azure[@]}" --set chat.restore.fromObject=$obj --set 'chat.hooks.network.azureApisCidrs={10.20.4.0/24}' > "$tmp/azure.yaml"
c=$(hook_cidrs "$tmp/azure.yaml")
grep -qx '10.20.4.0/24' <<< "$c" || fail "azure: chat hooks lack azureApisCidrs"
! grep -qx '199.36.153.4/30' <<< "$c" || fail "azure: chat hooks still carry the Google APIs range"
grep -qF "$obj" "$tmp/azure.yaml" || fail "az:// restore object not rendered"
python3 - "$tmp/azure.yaml" <<'PY'
import sys, yaml
cm = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "ConfigMap" and "restore.sh" in (d.get("data") or {}))
assert "axle_objects()" in cm["data"].get("axle-objects.sh", ""), "axle-objects.sh missing from the chat hook scripts"
assert "axle-objects.sh" in cm["data"]["restore.sh"], "restore.sh does not source axle-objects.sh"
PY
if render "${chat[@]}" "${azure[@]}" --set chat.restore.fromObject=s3://x/y >/dev/null 2>&1; then fail "s3:// restore object accepted"; fi
pass
