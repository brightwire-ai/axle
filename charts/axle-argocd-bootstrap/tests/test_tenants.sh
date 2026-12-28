#!/usr/bin/env bash
# Tenant projects are scoped to one namespace and two source repos.
source "$(dirname "$0")/lib.sh"
skip_without_helm
vals=$(mktemp); cat > "$vals" <<'V'
fleet: {repoURL: https://git.example.org/org/fleet.git}
charts: {registry: registry.example.org/axle}
tenants:
  - slug: alpha
  - slug: beta
    description: Second tenant
V
out=$(mktemp); render -f "$vals" > "$out"
assert_eq "$(count_kind AppProject < "$out")" 3 "hub + two tenant projects"
alpha=$(awk '/^  name: spoke-alpha$/,/^---/' "$out")
grep -q 'namespace: spoke-alpha' <<<"$alpha" || fail "alpha destination"
! grep -q 'namespace: spoke-beta' <<<"$alpha" || fail "alpha must not reach beta"
assert_eq "$(grep -c '^    - "' <<<"$alpha")" 2 "exactly two source repos"
grep -q 'https://git.example.org/org/fleet.git' <<<"$alpha" || fail "fleet repo source"
grep -q 'registry.example.org/axle' <<<"$alpha" || fail "registry source"
grep -q 'clusterResourceWhitelist: \[\]' <<<"$alpha" || fail "no cluster-scoped kinds by default"
grep -q 'description: "Second tenant"' "$out" || fail "description passthrough"

render -f "$vals" --set tenantProject.allowNamespaceResource=true > "$out"
assert_grep 'kind: Namespace' "$out" "namespace whitelist when allowed"
pass
