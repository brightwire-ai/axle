#!/usr/bin/env bash
# Cloud cost env wiring on the Control API (GCP BigQuery billing export vs Azure Cost Management):
# off/empty by default; provider-gated so GCP hubs never get AZURE_COST_* and Azure hubs never get GCP_BILLING_*.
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
assert_not_grep 'GCP_BILLING_EXPORT_TABLE_REFS|GCP_BILLING_RESOURCE_EXPORT_TABLE_REFS|AZURE_COST_SCOPE|CLOUD_COST_ALERT_' "$out" "no cloud cost env vars by default"

render "${gcp_base[@]}" \
  --set 'controlApi.cloudCost.gcp.billingExportTableRefs[0]=example-project.billing.gcp_billing_export_v1' \
  --set 'controlApi.cloudCost.gcp.billingResourceExportTableRefs[0]=example-project.billing.gcp_billing_export_resource_v1' \
  --set 'controlApi.cloudCost.gcp.namespaceLabel=k8s-namespace' \
  --set 'controlApi.cloudCost.gcp.otherServices[0]=Secret Manager' \
  --set 'controlApi.cloudCost.azure.scope=/subscriptions/00000000-0000-0000-0000-000000000001' \
  --set 'controlApi.cloudCost.alerts.dailySpikeMultiple=2.5' \
  > "$out"
assert_grep 'name: GCP_BILLING_EXPORT_TABLE_REFS' "$out" "GCP table refs rendered"
assert_grep 'value: "example-project.billing.gcp_billing_export_v1"' "$out" "GCP table ref value"
assert_grep 'name: GCP_BILLING_RESOURCE_EXPORT_TABLE_REFS' "$out" "GCP resource table refs rendered"
assert_grep 'value: "example-project.billing.gcp_billing_export_resource_v1"' "$out" "GCP resource table ref value"
assert_grep 'name: GCP_BILLING_NAMESPACE_LABEL' "$out" "GCP namespace label rendered"
assert_grep 'name: GCP_COST_OTHER_SERVICES' "$out" "GCP other services rendered"
assert_grep 'name: CLOUD_COST_ALERT_DAILY_SPIKE_X' "$out" "alert threshold rendered"
assert_not_grep 'AZURE_COST_SCOPE' "$out" "GCP hub never emits AZURE_COST_SCOPE"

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

render "${azure_base[@]}" \
  --set 'controlApi.cloudCost.azure.scope=/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-hub' \
  --set 'controlApi.cloudCost.azure.tenantTag=axle-tenant' \
  --set 'controlApi.cloudCost.azure.otherServices[0]=Key Vault' \
  --set 'controlApi.cloudCost.gcp.billingExportTableRefs[0]=example-project.billing.gcp_billing_export_v1' \
  > "$out"
assert_grep 'name: AZURE_COST_SCOPE' "$out" "Azure cost scope rendered"
assert_grep 'value: "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-hub"' "$out" "Azure scope value"
assert_grep 'name: AZURE_COST_TENANT_TAG' "$out" "Azure tenant tag rendered"
assert_grep 'name: AZURE_COST_OTHER_SERVICES' "$out" "Azure other services rendered"
assert_not_grep 'GCP_BILLING_EXPORT_TABLE_REFS' "$out" "Azure hub never emits GCP_BILLING_EXPORT_TABLE_REFS"

if render "${gcp_base[@]}" --set controlApi.cloudCost.unknownKey=1 > /dev/null 2>&1; then
  fail "unknown cloudCost key accepted"
fi
pass "cloud cost env wiring"
