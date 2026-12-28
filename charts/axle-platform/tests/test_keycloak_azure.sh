#!/usr/bin/env bash
# Split-horizon DNS for Keycloak on AKS (plan unit A9): edge.splitHorizon.hosts renders the axle-split-horizon.override
# key of kube-system/coredns-custom, one exact rewrite per host to its in-cluster Service; malformed names and targets
# are refused. Nothing on gcp, nothing without hosts.
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
hosts=(--set 'edge.splitHorizon.hosts[0].name=auth.axle.example.com'
  --set 'edge.splitHorizon.hosts[0].target=keycloak-http.platform.svc.cluster.local')

render "${hosts[@]}" > "$tmp/gcp.yaml"
assert_not_grep 'coredns-custom|axle-split-horizon' "$tmp/gcp.yaml" "no CoreDNS override on gcp"
render --set cloud.provider=azure > "$tmp/none.yaml"
assert_not_grep 'coredns-custom' "$tmp/none.yaml" "no CoreDNS override without hosts"

render --set cloud.provider=azure "${hosts[@]}" \
  --set 'edge.splitHorizon.hosts[1].name=mcp.axle.example.com' \
  --set 'edge.splitHorizon.hosts[1].target=mcp-axle.platform.svc.cluster.local' > "$tmp/azure.yaml"
python3 - "$tmp/azure.yaml" <<'PY' || fail "coredns-custom ConfigMap"
import sys, yaml
cm = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "ConfigMap" and d["metadata"]["name"] == "coredns-custom"]
assert len(cm) == 1, cm
cm = cm[0]
assert cm["metadata"]["namespace"] == "kube-system"
assert cm["data"] == {"axle-split-horizon.override":
    "rewrite stop name exact auth.axle.example.com keycloak-http.platform.svc.cluster.local\n"
    "rewrite stop name exact mcp.axle.example.com mcp-axle.platform.svc.cluster.local\n"}, cm["data"]
print("coredns-custom ok")
PY
if render --set cloud.provider=azure --set 'edge.splitHorizon.hosts[0].name=auth.axle.example.com' \
    --set 'edge.splitHorizon.hosts[0].target=10.0.0.10' >/dev/null 2>"$tmp/err"; then fail "an IP target must be refused"; fi
grep -q 'svc.cluster.local' "$tmp/err" || fail "target refusal: $(cat "$tmp/err")"
if render --set cloud.provider=azure --set 'edge.splitHorizon.hosts[0].name=*.axle.example.com' \
    --set 'edge.splitHorizon.hosts[0].target=keycloak-http.platform.svc.cluster.local' >/dev/null 2>"$tmp/err"; then fail "a wildcard name must be refused"; fi
pass
