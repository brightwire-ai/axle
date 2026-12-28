#!/usr/bin/env bash
# Object storage (plan unit A3): the sidecar's backup prefix is an object URL (az://<account>/<container> on azure,
# a bucket name or gs:// on gcp) passed through unchanged, and the sidecar's cloud-API egress follows the provider:
# network.googleApis on gcp (unchanged), network.azureApis on azure (Entra + Blob endpoint CIDRs), never both.
# Pulse on azure: workload-identity mode (the A2 PULSE_IDENTITY_MODE=none stopgap is retired), az:// buckets passed
# through, and the same provider switch on its cloud-API egress.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
common=(--set tenant.slug=acme-law --set tenant.hostname=example.test \
  --set secrets.cluster.name=axle --set secrets.cluster.location=us-central1 --set secrets.cluster.projectId=example-project \
  --set sidecar.identity.workloadPool=example-project.svc.id.goog --set 'network.apiServer.cidrs[0]=198.51.100.0/28')
azure=(--set cloud.provider=azure --set secrets.azure.vaultUrl=https://kv-ax1-t-0123abcd.vault.azure.net \
  --set secrets.azure.tenantId=00000000-0000-0000-0000-000000000000 --set secrets.azure.clientId=11111111-1111-1111-1111-111111111111 \
  --set tenant.azure.clientId=22222222-2222-2222-2222-222222222222)

egress_cidrs() { # $1 rendered file [$2 policy, default gateway-egress] -> its ipBlock CIDRs on port 443, one per line
python3 - "$1" "${2:-gateway-egress}" <<'PY'
import sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == sys.argv[2]:
        for rule in d["spec"].get("egress", []):
            if any(p.get("port") == 443 for p in rule.get("ports", [])):
                for to in rule.get("to", []):
                    if "ipBlock" in to:
                        print(to["ipBlock"]["cidr"])
PY
}

out="$tmp/gcp.yaml"
render "${common[@]}" --set tenant.gsaEmail=acme@example-project.iam.gserviceaccount.com --set sidecar.backupBucket=example-project-acme-law-backups > "$out"
egress_cidrs "$out" | grep -qx '199.36.153.4/30' || fail "gcp: googleApis egress missing"
assert_grep 'value: "example-project-acme-law-backups"' "$out" "gcp backup bucket"

out="$tmp/azure.yaml"
render "${common[@]}" "${azure[@]}" --set sidecar.backupBucket=az://stax1prod/acme-law-backups \
  --set 'network.azureApis.cidrs[0]=10.20.4.0/24' --set 'network.azureApis.cidrs[1]=203.0.113.0/24' > "$out"
cidrs=$(egress_cidrs "$out")
grep -qx '10.20.4.0/24' <<< "$cidrs" || fail "azure: private-endpoint subnet missing from the sidecar egress"
grep -qx '203.0.113.0/24' <<< "$cidrs" || fail "azure: Entra range missing from the sidecar egress"
! grep -qx '199.36.153.4/30' <<< "$cidrs" || fail "azure: Google APIs range rendered"
assert_grep 'value: "az://stax1prod/acme-law-backups"' "$out" "azure backup prefix"

# Pulse on azure: Blob through Entra Workload Identity, az:// buckets, azureApis egress.
pulse=(--set pulse.enabled=true --set pulse.identity.enabled=true --set tenant.azure.pulseClientId=33333333-3333-3333-3333-333333333333 \
  --set pulse.config.dashboardsBucket=az://stax1prod/acme-law-dashboards --set pulse.config.datasetsBucket=az://stax1prod/acme-law-datasets \
  --set pulse.config.docsBucket=az://stax1prod/acme-law-docs)
out="$tmp/azure-pulse.yaml"
render "${common[@]}" "${azure[@]}" "${pulse[@]}" --set 'network.azureApis.cidrs[0]=10.20.4.0/24' > "$out"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "pulse")
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0].get("env", [])}
assert env.get("PULSE_IDENTITY_MODE") == "workload-identity", env
assert env.get("AXLE_CLOUD_PROVIDER") == "azure", env
cm = "\n".join(str(v) for d in docs if d["kind"] == "ConfigMap" for v in (d.get("data") or {}).values())
for b in ("az://stax1prod/acme-law-dashboards", "az://stax1prod/acme-law-datasets", "az://stax1prod/acme-law-docs"):
    assert b in cm, f"{b} not in the pulse config"
PY
cidrs=$(egress_cidrs "$out" pulse)
grep -qx '10.20.4.0/24' <<< "$cidrs" || fail "azure: pulse egress lacks network.azureApis"
! grep -qx '199.36.153.4/30' <<< "$cidrs" || fail "azure: pulse egress has the Google APIs range"
render "${common[@]}" "${azure[@]}" "${pulse[@]}" --set pulse.identity.enabled=false > "$tmp/azure-noid.yaml"
grep -A1 'name: PULSE_IDENTITY_MODE' "$tmp/azure-noid.yaml" | grep -q 'value: none' || fail "azure without pulse.identity: mode none"

out="$tmp/azure-empty.yaml"
render "${common[@]}" "${azure[@]}" > "$out"
[ -z "$(egress_cidrs "$out" | grep -x '199.36.153.4/30' || true)" ] || fail "azure without azureApis: Google APIs range rendered"
pass
