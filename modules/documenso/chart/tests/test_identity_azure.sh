#!/usr/bin/env bash
# Identity provider (plan unit A2): cloud.provider=azure (or the shared secrets.provider) renders the Entra
# workload-identity annotations on the module ServiceAccount, the webhook pod label on every pod that runs as
# it, AXLE_CLOUD_PROVIDER on the containers that mint cloud tokens (hooks, sync, build, indexer) and no
# metadata-server egress; the default (gcp) renders none of that.
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
ids=(--set tenant.azure.clientId=11111111-1111-1111-1111-111111111111 --set secrets.azure.tenantId=00000000-0000-0000-0000-000000000000)
# Plan unit A5: on azure every database client verifies TLS, so the azure renders carry a CA bundle.
dbca=(--set-string 'database.sslCa=-----BEGIN CERTIFICATE-----')

render > "$tmp/gcp.yaml"
assert_not_grep 'azure.workload.identity' "$tmp/gcp.yaml" "gcp render"
assert_not_grep '^ *- name: AXLE_CLOUD_PROVIDER' "$tmp/gcp.yaml" "gcp render"
render "${ids[@]}" > "$tmp/gcp-ids.yaml"
cmp -s "$tmp/gcp.yaml" "$tmp/gcp-ids.yaml" || fail "azure ids must not change the gcp render"

check() {
python3 - "$1" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
sas = [d for d in docs if d["kind"] == "ServiceAccount"]
assert sas, "no ServiceAccount rendered"
for sa in sas:
    ann = sa["metadata"].get("annotations") or {}
    assert ann.get("azure.workload.identity/client-id") == "11111111-1111-1111-1111-111111111111", (sa["metadata"]["name"], ann)
    assert ann.get("azure.workload.identity/tenant-id") == "00000000-0000-0000-0000-000000000000", ann
    assert "iam.gke.io/gcp-service-account" not in ann, "no GCP annotation on azure"
names = {sa["metadata"]["name"] for sa in sas}
def templates(d):
    if d["kind"] in ("Deployment", "Job"): return [d["spec"]["template"]]
    if d["kind"] == "CronJob": return [d["spec"]["jobTemplate"]["spec"]["template"]]
    return []
pods = hooks = 0
for d in docs:
    for t in templates(d):
        if t["spec"].get("serviceAccountName") not in names: continue
        pods += 1
        assert t["metadata"].get("labels", {}).get("azure.workload.identity/use") == "true", ("pod label", d["kind"], d["metadata"]["name"])
        for c in t["spec"].get("containers", []) + t["spec"].get("initContainers", []):
            env = {e.get("name"): e.get("value") for e in c.get("env", [])}
            if c["name"] in ("hook", "sync-init", "refresh", "build", "indexer", "eval", "connectors"):
                hooks += 1
                assert env.get("AXLE_CLOUD_PROVIDER") == "azure", ("env", d["metadata"]["name"], c["name"])
assert pods and hooks, (pods, hooks)
for d in docs:
    if d["kind"] != "NetworkPolicy": continue
    for rule in d["spec"].get("egress") or []:
        for to in rule.get("to") or []:
            cidr = (to.get("ipBlock") or {}).get("cidr", "")
            assert not cidr.startswith("169.254."), ("metadata egress on azure", d["metadata"]["name"])
print(f"azure: {len(sas)} SA, {pods} pods labelled, {hooks} token-minting containers")
PY
}
render "${dbca[@]}" --set cloud.provider=azure "${ids[@]}" > "$tmp/azure.yaml"
check "$tmp/azure.yaml"
# secrets.provider (the key the spoke values share) is honoured alone; cloud.provider wins when both are set.
render "${dbca[@]}" --set secrets.provider=azure "${ids[@]}" > "$tmp/alias.yaml"
check "$tmp/alias.yaml"
render --set secrets.provider=azure --set cloud.provider=gcp "${ids[@]}" > "$tmp/override.yaml"
cmp -s "$tmp/gcp.yaml" "$tmp/override.yaml" || fail "cloud.provider=gcp must override secrets.provider=azure"
# Missing ids and unknown providers fail with a named message.
if render "${dbca[@]}" --set cloud.provider=azure --set secrets.azure.tenantId=t >/dev/null 2>"$tmp/err"; then fail "render succeeded without tenant.azure.clientId"; fi
grep -q "tenant.azure.clientId is required" "$tmp/err" || fail "missing clientId should name the value"
if render "${dbca[@]}" --set cloud.provider=azure --set tenant.azure.clientId=c >/dev/null 2>"$tmp/err"; then fail "render succeeded without secrets.azure.tenantId"; fi
grep -q "secrets.azure.tenantId is required" "$tmp/err" || fail "missing tenantId should name the value"
if render --set cloud.provider=aws >/dev/null 2>&1; then fail "unknown provider should fail"; fi
pass
