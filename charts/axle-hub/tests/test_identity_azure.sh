#!/usr/bin/env bash
# Identity provider (plan unit A2): on cloud.provider=azure every hub ServiceAccount carries the Entra
# workload-identity annotations (client id per component, one tenant id), every pod that runs as one is
# labelled azure.workload.identity/use and gets AXLE_CLOUD_PROVIDER=azure, and no GKE annotation renders;
# on gcp nothing changes (no label, no AXLE_CLOUD_PROVIDER outside the Control API).
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
IMG=registry.example.com/axle/mcp@sha256:0000000000000000000000000000000000000000000000000000000000000000
CA_IMG=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
RUNNER_IMG=registry.example.com/axle/runner@sha256:3333333333333333333333333333333333333333333333333333333333333333
MI_IMG=registry.example.com/axle/mail-inbound@sha256:0000000000000000000000000000000000000000000000000000000000000000
all=(--set controlApi.enabled=true --set controlApi.image="$CA_IMG" --set controlApi.db.host=10.0.0.5 \
  --set 'controlApi.tenants[0].slug=alpha' \
  --set runners.enabled=true --set runners.image="$RUNNER_IMG" --set 'runners.allowedRepos={example-org/example-fleet}' \
  --set mail.inbound.enabled=true --set mail.inbound.image="$MI_IMG" --set 'mail.inbound.tenants[0]=alpha' \
  --set 'mail.inbound.network.edgeCidrs[0]=130.211.0.0/22' \
  --set governedGateway.enabled=true --set 'governedGateway.tenants.example.policySet=default' \
  --set 'governedGateway.tenants.example.servers[0]=planka' --set 'governedGateway.tenants.example.personas[0]=sophia-marketing' \
  --set mcp.servers.planka.enabled=true --set mcp.servers.planka.image="$IMG" --set 'mcp.servers.planka.tenants[0]=example')
gsa=(--set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com \
  --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com \
  --set llmProxy.serviceAccount.gsaEmail=llm-proxy@example-project.iam.gserviceaccount.com \
  --set mail.inbound.serviceAccount.gsaEmail=mail-inbound@example-project.iam.gserviceaccount.com \
  --set governedGateway.serviceAccount.gsaEmail=governed-gateway@example-project.iam.gserviceaccount.com \
  --set mcp.servers.planka.gsaEmail=mcp-planka@example-project.iam.gserviceaccount.com)
azure=(--set cloud.provider=azure --set cloud.azure.platformVaultUrl=https://kv-ax1-platform.vault.azure.net \
  --set cloud.azure.tenantId=00000000-0000-0000-0000-000000000000 --set cloud.azure.keyVaultPrefix=ax1 \
  --set cloud.azure.externalSecretsClientId=22222222-2222-2222-2222-222222222222 --set cloud.azure.controlApiClientId=33333333-3333-3333-3333-333333333333 \
  --set cloud.azure.clientIds.llmProxy=44444444-4444-4444-4444-444444444444 --set cloud.azure.clientIds.mailInbound=55555555-5555-5555-5555-555555555555 \
  --set cloud.azure.clientIds.governedGateway=66666666-6666-6666-6666-666666666666 --set cloud.azure.clientIds.runners=77777777-7777-7777-7777-777777777777 \
  --set cloud.azure.mcpClientIds.planka=88888888-8888-8888-8888-888888888888 \
  --set cloud.azure.subscriptionId=99999999-9999-9999-9999-999999999999 --set cloud.azure.clientIds.contentPublisher=aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa \
  --set-string 'controlApi.db.sslCa=-----BEGIN CERTIFICATE-----')

out="$tmp/gcp.yaml"
render "${all[@]}" "${gsa[@]}" > "$out"
assert_not_grep 'azure.workload.identity' "$out" "gcp render carries no azure annotation or label"
assert_eq "$(grep -c 'iam.gke.io/gcp-service-account' "$out")" 6 "six GKE annotations on gcp"
assert_eq "$(grep -c 'name: AXLE_CLOUD_PROVIDER' "$out")" 1 "only the Control API sets AXLE_CLOUD_PROVIDER on gcp"
assert_not_grep 'AZURE_SUBSCRIPTION_ID\|AZURE_CONTENT_PUBLISHER_CLIENT_ID\|AZURE_PUBLISH_RUNNER' "$out" "no content-publisher env on gcp"
assert_not_grep 'CLOUD_POWER_WORKFLOW_ID' "$out" "no power runner env on gcp"

out="$tmp/azure.yaml"
render "${all[@]}" "${azure[@]}" > "$out"
assert_not_grep 'iam.gke.io' "$out" "no GKE annotation on azure"
python3 - "$out" <<'PY'
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
sas = {d["metadata"]["name"]: d["metadata"].get("annotations", {}) for d in docs if d["kind"] == "ServiceAccount"}
want = {"llm-proxy": "4444", "mail-inbound": "5555", "governed-gateway": "6666", "runner": "7777", "mcp-planka": "8888", "control-api": "3333"}
for name, prefix in want.items():
    ann = sas[name]
    assert ann["azure.workload.identity/client-id"].startswith(prefix), (name, ann)
    assert ann["azure.workload.identity/tenant-id"] == "00000000-0000-0000-0000-000000000000", (name, ann)
pods = {}
for d in docs:
    if d["kind"] == "Deployment":
        pods[d["metadata"]["name"]] = d["spec"]["template"]
    if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "control-api-runner-job":
        pods["runner-job"] = json.loads(d["data"]["job.json"])["spec"]["template"]
for name in ["mail-inbound", "governed-gateway", "mcp-planka", "control-api", "runner-job"]:
    tpl = pods[name]
    assert tpl["metadata"]["labels"].get("azure.workload.identity/use") == "true", (name, tpl["metadata"]["labels"])
    env = {e["name"]: e.get("value") for c in tpl["spec"]["containers"] for e in c.get("env", [])}
    assert env.get("AXLE_CLOUD_PROVIDER") == "azure", (name, env)
# Content-repo publish (plan unit A3): the Control API carries the subscription and the content-publisher client id.
ca = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
ca_env = {e["name"]: e.get("value") for c in ca["spec"]["template"]["spec"]["containers"] for e in c.get("env", [])}
assert ca_env.get("AZURE_SUBSCRIPTION_ID") == "99999999-9999-9999-9999-999999999999", ca_env
assert ca_env.get("AZURE_CONTENT_PUBLISHER_CLIENT_ID") == "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", ca_env
assert "AZURE_PUBLISH_RUNNER" not in ca_env, ca_env
assert "CLOUD_POWER_WORKFLOW_ID" not in ca_env, ca_env
assert "FOUNDRY_RESOURCE_GROUP" not in ca_env, ca_env
assert "FOUNDRY_ACCOUNT" not in ca_env, ca_env
assert "FOUNDRY_PREPARE_ENABLED" not in ca_env, ca_env
job = json.loads(next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "control-api-runner-job")["data"]["job.json"])
assert "azure.workload.identity/use" not in job["metadata"]["labels"], "the Job's own labels stay the runner contract"
print("azure identity render ok")
PY
out="$tmp/azure-power.yaml"
render "${all[@]}" "${azure[@]}" \
  --set-string cloud.azure.powerWorkflowId=/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-example/providers/Microsoft.Logic/workflows/logic-example-hibernation \
  > "$out"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
ca = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
ca_env = {e["name"]: e.get("value") for c in ca["spec"]["template"]["spec"]["containers"] for e in c.get("env", [])}
want = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-example/providers/Microsoft.Logic/workflows/logic-example-hibernation"
assert ca_env.get("CLOUD_POWER_WORKFLOW_ID") == want, ca_env
print("power runner env ok")
PY
# F4 Q6: the runner does not use the projected token. The allowlist flag drops
# the pod label. The ServiceAccount annotation stays. Flag off (the render above)
# still labels the pod.
out="$tmp/azure-f4.yaml"
render "${all[@]}" "${azure[@]}" --set runners.egressAllowlist=true > "$out"
python3 - "$out" <<'PY'
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
job = json.loads(next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "control-api-runner-job")["data"]["job.json"])
labels = job["spec"]["template"]["metadata"]["labels"]
assert labels.get("azure.workload.identity/use") != "true", labels
assert "azure.workload.identity/use" not in labels, labels
env = {e["name"]: e.get("value") for c in job["spec"]["template"]["spec"]["containers"] for e in c.get("env", [])}
assert env.get("AXLE_CLOUD_PROVIDER") == "azure"
volumes = job["spec"]["template"]["spec"]["volumes"]
assert not any("secret" in v or "projected" in v for v in volumes), "rendered job has a secret volume"
sas = {d["metadata"]["name"]: d["metadata"].get("annotations", {}) for d in docs if d["kind"] == "ServiceAccount"}
assert sas["runner"]["azure.workload.identity/client-id"].startswith("7777")
ca = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
assert ca["spec"]["template"]["metadata"]["labels"].get("azure.workload.identity/use") == "true"
print("q6 runner identity label dropped")
PY
out="$tmp/foundry.yaml"
render "${all[@]}" "${azure[@]}" \
  --set cloud.azure.foundry.resourceGroup=rg-example-platform \
  --set cloud.azure.foundry.account=ai-example \
  --set cloud.azure.foundry.location=eastus2 \
  --set cloud.azure.foundry.project=axle > "$out"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
ca = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
ca_env = {e["name"]: e.get("value") for c in ca["spec"]["template"]["spec"]["containers"] for e in c.get("env", [])}
assert ca_env.get("FOUNDRY_RESOURCE_GROUP") == "rg-example-platform", ca_env
assert ca_env.get("FOUNDRY_ACCOUNT") == "ai-example", ca_env
assert ca_env.get("FOUNDRY_LOCATION") == "eastus2", ca_env
assert ca_env.get("FOUNDRY_PROJECT") == "axle", ca_env
assert ca_env.get("FOUNDRY_PREPARE_ENABLED") == "false", ca_env
print("foundry env render ok")
PY
# Optional VNet-attached publish runner label (Option A1).
out="$tmp/azure-publish-runner.yaml"
render "${all[@]}" "${azure[@]}" --set cloud.azure.publishRunner=axle-publish-runner > "$out"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
ca = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
ca_env = {e["name"]: e.get("value") for c in ca["spec"]["template"]["spec"]["containers"] for e in c.get("env", [])}
assert ca_env.get("AZURE_PUBLISH_RUNNER") == "axle-publish-runner", ca_env
print("azure publishRunner env ok")
PY
! render --set 'cloud.azure.publishRunner=bad runner' >/dev/null 2>&1 || fail "schema accepted an invalid publishRunner label"
# A missing client id names the value.
if render "${all[@]}" "${azure[@]}" --set cloud.azure.clientIds.runners= >/dev/null 2>"$tmp/err"; then fail "render succeeded without clientIds.runners"; fi
grep -q "cloud.azure.clientIds.runners is required" "$tmp/err" || fail "missing runners client id should name the value"
! render --set cloud.azure.clientIds.bogus=1 >/dev/null 2>&1 || fail "schema accepted an unknown clientIds key"
pass
