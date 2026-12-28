#!/usr/bin/env bash
# Optional features add objects; disabling the sidecar removes the API token.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)

WI='--set pulse.identity.enabled=true --set tenant.gsaEmail=tenant-example@example.iam.gserviceaccount.com --set sidecar.identity.workloadPool=example.svc.id.goog --set secrets.cluster.name=c --set secrets.cluster.location=l --set secrets.cluster.projectId=example-project'
# shellcheck disable=SC2086
render --set pulse.enabled=true --set pulse.hostname=pulse.example.com --set modules.planka.enabled=true \
  --set 'pulse.config.featureFlags.publicDashboards=true' $WI > "$out"
assert_eq "$(count_kind Deployment < "$out")" 2 "pulse deployment"
assert_eq "$(count_kind HTTPRoute < "$out")" 1 "pulse HTTPRoute"
assert_eq "$(count_kind ExternalSecret < "$out")" 2 "pulse secrets"
assert_grep 'PULSE_MODULES: "planka"' "$out" "module list reaches Pulse config"
assert_grep 'FEATURE_PUBLIC_DASHBOARDS: "true"' "$out" "feature flag"
assert_grep 'KEYCLOAK_REALM: "client-example"' "$out" "default realm follows the tenant realm convention"
assert_grep 'PULSE_PUBLIC_URL: "https://pulse.example.com"' "$out" "public URL from pulse.hostname"
assert_grep 'secretKey: CONTROL_API_TOKEN' "$out" "pulse-secrets carries the tenant Control API token"
assert_grep 'kind: HealthCheckPolicy' "$out" "LB health check on the health route"
assert_grep 'iam.gke.io/gcp-service-account' "$out" "pulse ServiceAccount carries the tenant GSA annotation"
# Default identity mode: GKE Workload Identity through the metadata server as ServiceAccount/pulse.
# No projected ServiceAccount token (admission policy axle-no-sa-token-automount stays untouched),
# no credential file; the pulse NetworkPolicy alone opens 169.254.169.254:80.
pulse_deploy() { sed -n '/^kind: Deployment/,/^---/p' "$out" | sed -n '/^  name: pulse$/,$p'; }
pulse_netpol() { sed -n '/^kind: NetworkPolicy/,/^---/p' "$out" | awk '/^  name: pulse$/{p=1} p'; }
assert_grep 'value: metadata' <(pulse_deploy) "PULSE_IDENTITY_MODE=metadata"
assert_grep 'value: assume-present' <(pulse_deploy) "METADATA_SERVER_DETECTION=assume-present"
! pulse_deploy | grep -q 'serviceAccountToken:' || fail "metadata mode mounts no projected token"
! pulse_deploy | grep -q 'GOOGLE_APPLICATION_CREDENTIALS' || fail "metadata mode needs no credential file"
! grep -q 'name: pulse-gcp-credential' "$out" || fail "metadata mode renders no credential ConfigMap"
assert_grep 'cidr: 169.254.169.254/32' <(pulse_netpol) "pulse policy admits the metadata server"
assert_eq "$(grep -c 'cidr: 169.254.169.254/32' "$out")" 1 "metadata route exists for the pulse pod only"
! grep -q 'automountServiceAccountToken: true' "$out" || fail "no SA token automount"
# Explicit projected-token mode: the sidecar pattern (credential file + projected token), no metadata route.
# shellcheck disable=SC2086
render --set pulse.enabled=true --set pulse.hostname=pulse.example.com --set pulse.identity.mode=projected-token $WI > "$out"
assert_grep 'name: pulse-gcp-credential' "$out" "pulse credential configuration rendered"
assert_grep 'GOOGLE_APPLICATION_CREDENTIALS' "$out" "pulse container points at the credential configuration"
assert_grep 'value: credential-file' <(pulse_deploy) "PULSE_IDENTITY_MODE=credential-file"
! grep -q 'cidr: 169.254.169.254/32' "$out" || fail "projected-token mode opens no metadata route"
render --set pulse.enabled=true --set pulse.hostname=pulse.example.com --set pulse.identity.enabled=true --set pulse.identity.mode=projected-token --set sidecar.identity.workloadPool= > "$out"
! grep -q 'name: pulse-gcp-credential' "$out" || fail "no identity config without a workload pool"
# Identity on (chart default since #2298): metadata mode rendered unless explicitly opted out.
render --set pulse.enabled=true --set pulse.hostname=pulse.example.com --set tenant.gsaEmail=tenant-example@example.iam.gserviceaccount.com --set sidecar.identity.workloadPool=example.svc.id.goog --set secrets.cluster.name=c --set secrets.cluster.location=l --set secrets.cluster.projectId=example-project > "$out"
assert_grep 'value: metadata' <(pulse_deploy) "pulse identity defaults to metadata mode"
assert_grep 'cidr: 169.254.169.254/32' <(pulse_netpol) "default pulse policy admits the metadata server"
# Explicit identity opt-out: no token, no metadata route, no mode variable.
render --set pulse.enabled=true --set pulse.identity.enabled=false --set pulse.hostname=pulse.example.com --set tenant.gsaEmail=tenant-example@example.iam.gserviceaccount.com --set sidecar.identity.workloadPool=example.svc.id.goog --set secrets.cluster.name=c --set secrets.cluster.location=l --set secrets.cluster.projectId=example-project > "$out"
! pulse_deploy | grep -q 'serviceAccountToken:' || fail "pulse identity off renders no token"
! grep -q 'PULSE_IDENTITY_MODE' "$out" || fail "no identity mode variable when identity is off"
! grep -q 'cidr: 169.254.169.254/32' "$out" || fail "no metadata route when identity is off"
! helm template t "$CHART_DIR" --set pulse.enabled=true --set pulse.identity.enabled=true --set pulse.identity.mode=bogus >/dev/null 2>&1 || fail "unknown identity mode must be rejected"
render --set pulse.enabled=true --set pulse.hostname=pulse.example.com --set modules.planka.enabled=true \
  --set 'pulse.config.featureFlags.publicDashboards=true' > "$out"
assert_eq "$(grep -c '^kind: \(Deployment\|StatefulSet\|Job\|CronJob\)$' "$out")" 2 "modules render no workloads"

render --set 'network.cloudSql.cidrs={10.9.8.7/32}' > "$out"
assert_grep 'cidr: 10.9.8.7/32' "$out" "cloud sql cidr"
assert_grep 'axle.dev/cloudsql-client: "true"' "$out" "cloud sql opt-in selector"
assert_eq "$(count_kind NetworkPolicy < "$out")" 6 "cloud sql policy added"

render --set sidecar.enabled=false > "$out"
assert_not_grep 'kube-api-token' "$out" "no token volume without sidecar"
assert_grep 'axle.dev/needs-k8s-api: "false"' "$out" "annotation off without sidecar"
assert_grep 'serviceAccountName: gateway' "$out" "gateway SA without sidecar"
assert_eq "$(count_kind NetworkPolicy < "$out")" 4 "sidecar ingress policy removed"

render --set sidecar.identity.workloadIdentityProvider=//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/p/providers/x \
  --set tenant.gsaEmail=spoke-example@example-project.iam.gserviceaccount.com > "$out"
assert_grep 'name: sidecar-gcp-credential' "$out" "WIF credential configmap"
assert_grep 'iam.gke.io/gcp-service-account: "spoke-example@example-project.iam.gserviceaccount.com"' "$out" "WI annotation"
assert_grep 'service_account_impersonation_url' "$out" "impersonation in credential config"

vals=$(mktemp); printf 'gateway:\n  baseConfigOverrides:\n    session:\n      reset:\n        idleMinutes: 42\n' > "$vals"
render -f "$vals" > "$out"
assert_grep '"idleMinutes": 42' "$out" "baseConfigOverrides merge"

# The fleet's modules.yaml is a list of {name, enabled, state, values} (the spoke Application passes it as a value
# file): Pulse gets the names, not the list indexes; disabled and uninstalling entries are off.
printf '%s\n' 'modules:' '  - name: planka' '    enabled: true' '  - name: twenty' '  - name: akaunting' '    enabled: false' \
  '  - name: site' '    state: uninstall' '  - name: docs' '    values: {module: {hostname: docs.example.com}}' > "$vals"
# shellcheck disable=SC2086
render --set pulse.enabled=true --set pulse.hostname=pulse.example.com -f "$vals" $WI > "$out"
assert_grep 'PULSE_MODULES: "docs,planka,twenty"' "$out" "list-form modules reach Pulse by name"
pass
