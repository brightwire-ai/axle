#!/usr/bin/env bash
# Opt-in VNet-attached publish-runner namespaces and NetworkPolicies (Option A1).
# Default off (no arc-systems or arc-runners resources rendered). When enabled,
# enforces distinct non-tenant namespaces, required API server CIDRs, IMDS/RFC1918
# exclusions, and explicit blob Private Endpoint egress on TCP 443.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

# Default off: nothing rendered for ARC.
out="$tmp/default.yaml"
# shellcheck disable=SC2119
render > "$out"
assert_not_grep 'arc-systems\|arc-runners\|publish-runner' "$out" "publishRunner off by default"

# Enabled with API server CIDR and blob PE CIDR.
out="$tmp/enabled.yaml"
render \
  --set publishRunner.enabled=true \
  --set 'publishRunner.network.apiServerCidrs={172.16.0.1/32}' \
  --set 'publishRunner.network.storagePrivateEndpointCidrs={10.0.18.7/32}' \
  > "$out"

python3 - "$out" <<'PY' || fail "publishRunner enabled manifest assertions"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
ns = {d["metadata"]["name"]: d for d in docs if d["kind"] == "Namespace"}
assert "arc-systems" in ns and "arc-runners" in ns, list(ns)
assert ns["arc-runners"]["metadata"]["labels"]["pod-security.kubernetes.io/enforce"] == "restricted"
assert ns["arc-runners"]["metadata"]["labels"]["pod-security.kubernetes.io/warn"] == "restricted"
assert ns["arc-runners"]["metadata"]["labels"]["axle.dev/plane"] == "publish-runner"
assert ns["arc-systems"]["metadata"]["labels"]["axle.dev/plane"] == "publish-runner-system"

nps = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["namespace"] in ("arc-runners", "arc-systems")]
by_name = {d["metadata"]["name"]: d for d in nps}
runner_nps = [d for d in nps if d["metadata"]["namespace"] == "arc-runners"]
sys_nps = [d for d in nps if d["metadata"]["namespace"] == "arc-systems"]
assert len(runner_nps) == 4, [d["metadata"]["name"] for d in runner_nps]
assert len(sys_nps) == 5, [d["metadata"]["name"] for d in sys_nps]

pe = by_name["axle-publish-runner-egress-storage-pe"]["spec"]["egress"]
assert pe == [{"to": [{"ipBlock": {"cidr": "10.0.18.7/32"}}], "ports": [{"port": 443, "protocol": "TCP"}]}], pe

for name in ("axle-publish-runner-egress-internet", "axle-publish-runner-sys-egress-internet"):
    exc = by_name[name]["spec"]["egress"][0]["to"][0]["ipBlock"]["except"]
    assert "169.254.0.0/16" in exc and "10.0.0.0/8" in exc, (name, exc)

api = by_name["axle-publish-runner-sys-egress-apiserver"]["spec"]["egress"]
assert api[0]["to"] == [{"ipBlock": {"cidr": "172.16.0.1/32"}}], api
assert api[0]["ports"] == [{"port": 443, "protocol": "TCP"}, {"port": 6443, "protocol": "TCP"}], api
print("publishRunner enabled ok")
PY

# Fail-closed checks.
if render --set publishRunner.enabled=true >/dev/null 2>"$tmp/err"; then
  fail "enabled without apiServerCidrs should fail"
fi
grep -q "apiServerCidrs must be non-empty" "$tmp/err" || fail "missing apiServerCidrs message"

if render --set publishRunner.enabled=true --set 'publishRunner.network.apiServerCidrs={172.16.0.1/32}' \
  --set publishRunner.runnerNamespace=arc-systems >/dev/null 2>"$tmp/err"; then
  fail "identical systemNamespace and runnerNamespace should fail"
fi
grep -q "must be distinct" "$tmp/err" || fail "missing distinct namespace message"

if render --set publishRunner.enabled=true --set 'publishRunner.network.apiServerCidrs={172.16.0.1/32}' \
  --set publishRunner.runnerNamespace=spoke-bad >/dev/null 2>"$tmp/err"; then
  fail "tenant-prefixed runnerNamespace should fail"
fi
grep -q "tenant prefix" "$tmp/err" || fail "missing tenant prefix message"

if render --set publishRunner.enabled=true --set 'publishRunner.network.apiServerCidrs={172.16.0.1/32}' \
  --set 'publishRunner.network.internetExceptCidrs={10.0.0.0/8}' >/dev/null 2>"$tmp/err"; then
  fail "internetExceptCidrs without IMDS should fail"
fi
grep -q "169.254.0.0/16" "$tmp/err" || fail "missing IMDS exclusion message"

if render --set publishRunner.enabled=true --set 'publishRunner.network.apiServerCidrs={172.16.0.1/32}' \
  --set 'publishRunner.network.internetExceptCidrs={169.254.0.0/16}' >/dev/null 2>"$tmp/err"; then
  fail "internetExceptCidrs without RFC1918 10.0.0.0/8 should fail"
fi
grep -q "10.0.0.0/8" "$tmp/err" || fail "missing RFC1918 exclusion message"

pass