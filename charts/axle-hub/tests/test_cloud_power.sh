#!/usr/bin/env bash
# Cloud power inventory env on the Control API: the ownership mark on Azure,
# and the runner id and name only when the chart values are set.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
trap 'rm -f "$out"' EXIT

gcp_base=(
  --set controlApi.enabled=true
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
  --set controlApi.db.host=10.0.0.5
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com
  --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test
)

render "${gcp_base[@]}" > "$out"
assert_not_grep 'CLOUD_POWER_' "$out" "GCP hub does not emit cloud power env"

azure_base=(
  --set cloud.provider=azure
  --set cloud.azure.tenantId=00000000-0000-0000-0000-000000000002
  --set cloud.azure.subscriptionId=00000000-0000-0000-0000-000000000001
  --set cloud.azure.keyVaultPrefix=ex1
  --set cloud.azure.platformVaultUrl=https://kv-ex1-platform.vault.azure.net
  --set cloud.azure.externalSecretsClientId=22222222-2222-2222-2222-222222222222
  --set cloud.azure.controlApiClientId=00000000-0000-0000-0000-000000000003
  --set cloud.azure.clientIds.llmProxy=44444444-4444-4444-4444-444444444444
  --set-string 'controlApi.db.sslCa=-----BEGIN CERTIFICATE-----'
  --set controlApi.enabled=true
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
  --set controlApi.db.host=pg.example.postgres.database.azure.com
  --set domain=example.test
)

render "${azure_base[@]}" > "$out"
assert_grep 'name: CLOUD_POWER_INSTALLATION' "$out" "Azure hub sets the ownership mark"
assert_grep 'value: "ex1"' "$out" "mark defaults to the key vault prefix"
assert_not_grep 'CLOUD_POWER_RUNNER_WORKFLOW_' "$out" "no runner env until the values are set"

render "${azure_base[@]}" \
  --set controlApi.cloudPower.installation=example \
  --set controlApi.cloudPower.runnerWorkflowId=/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/example-rg/providers/Microsoft.Logic/workflows/example-runner \
  --set controlApi.cloudPower.runnerWorkflowName=example-runner \
  > "$out"
assert_grep 'value: "example"' "$out" "installation override"
assert_grep 'name: CLOUD_POWER_RUNNER_WORKFLOW_ID' "$out" "runner id rendered"
assert_grep 'name: CLOUD_POWER_RUNNER_WORKFLOW_NAME' "$out" "runner name rendered"
assert_grep 'value: "example-runner"' "$out" "runner name value"

if render "${gcp_base[@]}" --set controlApi.cloudPower.unknownKey=1 > /dev/null 2>&1; then
  fail "unknown cloudPower key accepted"
fi
pass "cloud power env wiring"
