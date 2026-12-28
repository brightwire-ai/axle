#!/usr/bin/env bash
# Golden assertions on the rendered CEL for the rules the acceptance tests exercise.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
# shellcheck disable=SC2119  # render chart defaults; helm overrides are written at the call
render > "$out"

# (a) digest pin, :latest, REPLACE_TAG
assert_grep '"@sha256:\[a-fA-F0-9\]\{64\}\$"' "$out" "digest regex"
assert_grep "c.image.contains\('REPLACE_TAG'\)" "$out" "REPLACE_TAG rejection"
assert_grep "c.image.endsWith\(':latest'\)" "$out" "latest rejection"

# (b) automount + annotation escape hatch
assert_grep 'automountServiceAccountToken == false' "$out" "automount check"
assert_grep '"axle.dev/needs-k8s-api" in variables.podAnnotations' "$out" "needs-k8s-api annotation"
assert_grep 'c.name != "sidecar"' "$out" "sidecar-only mount"

# (c) secrets write roles
assert_grep '\["secrets","deployments","externalsecrets"\]' "$out" "sensitive resources list"
assert_grep '"deletecollection","\*"\]' "$out" "write verbs include wildcard"
assert_grep 'object.roleRef.name in variables.allowedClusterRoles' "$out" "clusterrole allowlist"

# (d) ExternalSecret prefix derives slug from the namespace object
assert_grep 'namespaceObject.metadata.labels\["axle.dev/tenant"\]' "$out" "slug from namespace label"
assert_grep "p.replace\('\{slug\}', variables.slug\)" "$out" "prefix substitution"
assert_grep "r.startsWith\('\^' \+ p\)" "$out" "find regexp anchored"

# (e)(f)(g)
assert_grep '\["cpu","memory"\]' "$out" "required limits"
assert_grep 'has\(v.hostPath\)' "$out" "hostPath check"
assert_grep '\["lite","standard","regulated"\]' "$out" "profiles list"
assert_grep 'object.metadata.name == variables.prefix \+ variables.slug' "$out" "namespace name matches slug"

# Every workload policy inspects Pods and the workload kinds.
for p in image-digest-pinned no-sa-token-automount resource-limits no-host-access; do
  block=$(awk "/^  name: axle-${p}\$/,/^---/" "$out")
  grep -q 'resources: \["pods"\]' <<<"$block" || fail "$p misses pods"
  grep -q '"cronjobs"' <<<"$block" || fail "$p misses cronjobs"
done

# Platform netpol: mcp-servers only from the governed gateway, never from tenants.
mcp=$(awk '/^  name: axle-ingress-mcp-servers$/,/^---/' "$out")
grep -q 'app.kubernetes.io/name: governed-gateway' <<<"$mcp" || fail "mcp ingress must come from governed-gateway"
! grep -q 'key: "axle.dev/tenant"' <<<"$mcp" || fail "mcp ingress must not allow tenant namespaces"

# control-api must admit the governed gateway (specialist roster). Same-namespace egress is not enough.
cap=$(awk '/^  name: axle-ingress-control-api$/,/^---/' "$out")
grep -q 'app.kubernetes.io/name: governed-gateway' <<<"$cap" || fail "control-api ingress must admit governed-gateway"
pass
