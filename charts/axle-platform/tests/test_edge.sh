#!/usr/bin/env bash
# Shared edge: off by default; on, it renders one Gateway pinned to the static
# address and certificate map, and the :80 -> https redirect route.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)

render > "$out"
assert_eq "$(count_kind Gateway < "$out")" 0 "no Gateway by default"
assert_eq "$(count_kind HTTPRoute < "$out")" 0 "no HTTPRoute by default"
assert_grep 'axle.dev/edge: "true"' "$out" "platform/hub namespaces carry the edge label"

render --set edge.enabled=true --set edge.certMapName=example-certmap --set edge.addressName=example-ipv4 > "$out"
assert_eq "$(count_kind Gateway < "$out")" 1 "one Gateway"
assert_eq "$(count_kind HTTPRoute < "$out")" 1 "one redirect HTTPRoute"
assert_grep 'networking.gke.io/certmap: "example-certmap"' "$out" "certmap annotation"
assert_grep 'value: "example-ipv4"' "$out" "NamedAddress"
assert_grep 'gatewayClassName: gke-l7-global-external-managed' "$out" "gateway class"
assert_not_grep '^      tls:' "$out" "no tls block with a certmap"
assert_grep 'sectionName: http$' "$out" "redirect attaches to the http listener"
assert_grep 'scheme: https' "$out" "redirect scheme"
gw=$(awk '/^kind: Gateway$/,/^---/' "$out")
grep -q 'from: Selector' <<<"$gw" || fail "https listener uses a namespace selector"
grep -q 'axle.dev/edge: "true"' <<<"$gw" || fail "selector matches the edge label"
grep -q 'from: Same' <<<"$gw" || fail "http listener admits platform routes only"
[ "$(grep -c '^    - name: ' <<<"$gw")" = 2 ] || fail "two listeners"

render --set edge.enabled=true --set edge.listeners.http.redirectToHttps=false > "$out"
assert_eq "$(count_kind HTTPRoute < "$out")" 0 "redirect can be disabled"
assert_not_grep 'networking.gke.io/certmap' "$out" "no certmap annotation without a map"
assert_not_grep '^  addresses:' "$out" "no addresses without a name"

render --set 'platformNetwork.services[0].name=edge-svc' --set 'platformNetwork.services[0].podSelector.app=x' \
  --set 'platformNetwork.services[0].ports={8080}' --set 'platformNetwork.services[0].from[0].cidrs={130.211.0.0/22}' > "$out"
assert_grep 'cidr: 130.211.0.0/22' "$out" "cidrs peer in an ingress allow"
pass
