#!/usr/bin/env bash
# Default values lint, render, validate, and produce the expected object set.
source "$(dirname "$0")/lib.sh"
skip_without_helm

"${HELM}" lint "${CHART_DIR}" >/dev/null || fail "helm lint failed"
out=$(mktemp); render > "$out"

assert_eq "$(count_kind Namespace < "$out")" 0 "namespace is Argo-owned by default"
assert_eq "$(count_kind ServiceAccount < "$out")" 3 "serviceaccount count"
assert_eq "$(count_kind Role < "$out")" 1 "exactly one Role"
assert_eq "$(count_kind RoleBinding < "$out")" 1 "exactly one RoleBinding"
assert_eq "$(count_kind SecretStore < "$out")" 1 "secretstore count"
assert_eq "$(count_kind ExternalSecret < "$out")" 1 "externalsecret count"
assert_eq "$(count_kind ConfigMap < "$out")" 6 "configmap count (openclaw-base, gateway-env, axle-policy, directives, pack-crons, agent-db-migrate)"
assert_eq "$(count_kind PersistentVolumeClaim < "$out")" 1 "pvc count"
assert_eq "$(count_kind Deployment < "$out")" 1 "deployment count (pulse off)"
assert_eq "$(count_kind Service < "$out")" 1 "service count"
assert_eq "$(count_kind HTTPRoute < "$out")" 0 "no HTTPRoute without hostname"
assert_eq "$(count_kind NetworkPolicy < "$out")" 5 "networkpolicy count"
assert_grep '^  namespace: spoke-example$' "$out" "namespace name"

# Every object carries the tenant label contract.
n_docs=$(grep -c '^kind:' "$out"); n_tenant=$(grep -c '^    axle.dev/tenant: "example"$' "$out")
[ "$n_tenant" -ge "$n_docs" ] || fail "axle.dev/tenant label missing on some objects ($n_tenant < $n_docs)"

render --set tenant.hostname=example.spokes.example.com > "$out"
assert_eq "$(count_kind HTTPRoute < "$out")" 1 "HTTPRoute with hostname"
assert_grep 'hostnames:\n?' "$out" "hostnames"
assert_grep 'name: axle-edge' "$out" "shared gateway parentRef"

render --set namespace.create=true > "$out"
assert_eq "$(count_kind Namespace < "$out")" 1 "namespace.create renders Namespace"
assert_grep 'axle.dev/managed-by: argo' "$out" "managed-by label on Namespace"

if [ -n "${KUBECONFORM}" ] && [ -x "${KUBECONFORM}" ]; then
  render > "$out"
  "${KUBECONFORM}" -strict -kubernetes-version 1.31.0 -schema-location default \
    -schema-location 'https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json' \
    "$out" || fail "kubeconform"
else
  echo "note: kubeconform not found; schema validation skipped"
fi
pass
