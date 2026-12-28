#!/usr/bin/env bash
# Argo CD UI on the shared edge: off by default, HTTPRoute + HealthCheckPolicy when on.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); render > "$out"
assert_eq "$(count_kind HTTPRoute < "$out")" 0 "no HTTPRoute by default"
! render --set ui.exposeViaEdge=true >/dev/null 2>&1 || fail "exposeViaEdge without hostname must fail"
render --set ui.exposeViaEdge=true --set ui.hostname=argocd.example.test > "$out"
assert_eq "$(count_kind HTTPRoute < "$out")" 1 "one HTTPRoute"
assert_eq "$(count_kind HealthCheckPolicy < "$out")" 1 "one HealthCheckPolicy"
assert_grep '^  namespace: argocd$' "$out" "route in the argocd namespace"
assert_grep 'sectionName: https' "$out" "attaches to the https listener"
assert_grep 'name: argocd-server$' "$out" "backend argocd-server"
assert_grep 'requestPath: /healthz' "$out" "health check path"
assert_grep 'weight: 1' "$out" "explicit backendRef weight"
pass
