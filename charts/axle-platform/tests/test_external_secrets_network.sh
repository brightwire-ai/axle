#!/usr/bin/env bash
# Opt-in default-deny NetworkPolicies for the external-secrets namespace.
# Off by default: the render stays byte-identical and no policy lands in that
# namespace. On: default-deny plus DNS, API server, secret-store, and webhook
# allows. Enabling without apiServerCidrs fails closed.
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

default="$tmp/default.yaml"
explicit_off="$tmp/off.yaml"
# shellcheck disable=SC2119
render > "$default"
render --set externalSecretsNetwork.enabled=false > "$explicit_off"
cmp -s "$default" "$explicit_off" || fail "enabled false is not byte-identical to the default render"
assert_eq "$(count_kind NetworkPolicy < "$default")" 9 "default networkpolicy count"

python3 - "$default" <<'PY' || fail "default render must not place a NetworkPolicy in external-secrets"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if isinstance(d, dict)]
eso = [d for d in docs if d.get("kind") == "NetworkPolicy" and (d.get("metadata") or {}).get("namespace") == "external-secrets"]
assert eso == [], [d["metadata"]["name"] for d in eso]
print("default render has no external-secrets NetworkPolicy")
PY

if render --set externalSecretsNetwork.enabled=true >/dev/null 2>"$tmp/err"; then
  fail "enabled without apiServerCidrs should fail"
fi
grep -q 'apiServerCidrs' "$tmp/err" || fail "missing apiServerCidrs message ($(cat "$tmp/err"))"

check_enabled() {
  local label=$1
  local file=$2
  local provider=$3
  python3 - "$file" "$provider" <<'PY' || fail "enabled render ($label)"
import sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if isinstance(d, dict)]
provider = sys.argv[2]
ns_created = [
    d["metadata"]["name"]
    for d in docs
    if d.get("kind") == "Namespace" and "argocd.argoproj.io/sync-options" not in ((d.get("metadata") or {}).get("annotations") or {})
]
nps = [d for d in docs if d.get("kind") == "NetworkPolicy"]
by_ns = {}
for d in nps:
    by_ns.setdefault(d["metadata"]["namespace"], []).append(d)

# Namespaces this chart is responsible for covering with default-deny.
covered = {"platform", "external-secrets"}
for ns in covered:
    assert ns in ns_created, (ns, ns_created)
    deny = [
        d for d in by_ns.get(ns, [])
        if d["spec"].get("podSelector") == {}
        and set(d["spec"].get("policyTypes") or []) >= {"Ingress", "Egress"}
        and not d["spec"].get("ingress")
        and not d["spec"].get("egress")
    ]
    assert deny, f"no default-deny NetworkPolicy in {ns}"

eso = {d["metadata"]["name"]: d for d in by_ns.get("external-secrets", [])}
assert eso, "no NetworkPolicy in external-secrets"

deny = next(d for d in eso.values() if d["spec"].get("podSelector") == {} and set(d["spec"].get("policyTypes") or []) >= {"Ingress", "Egress"} and not d["spec"].get("ingress") and not d["spec"].get("egress"))
assert deny["metadata"]["namespace"] == "external-secrets"

def egress_ports(policy):
    ports = []
    for rule in policy["spec"].get("egress") or []:
        for p in rule.get("ports") or []:
            ports.append(p.get("port"))
    return ports

dns = next(d for d in eso.values() if 53 in egress_ports(d))
dns_rule = dns["spec"]["egress"][0]
assert any(
    (peer.get("namespaceSelector") or {}).get("matchLabels", {}).get("kubernetes.io/metadata.name") == "kube-system"
    for peer in dns_rule["to"]
), dns_rule

api = next(
    d for d in eso.values()
    if any(
        (peer.get("ipBlock") or {}).get("cidr") == "172.16.0.0/28"
        for rule in d["spec"].get("egress") or []
        for peer in rule.get("to") or []
    )
)
api_ports = {(p["port"], p["protocol"]) for p in api["spec"]["egress"][0]["ports"]}
assert (443, "TCP") in api_ports and (6443, "TCP") in api_ports, api_ports

store = next(
    d for d in eso.values()
    if any(
        (peer.get("ipBlock") or {}).get("cidr") == "0.0.0.0/0"
        for rule in d["spec"].get("egress") or []
        for peer in rule.get("to") or []
    )
)
block = store["spec"]["egress"][0]["to"][0]["ipBlock"]
assert block["cidr"] == "0.0.0.0/0"
for cidr in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10"):
    assert cidr in (block.get("except") or []), (cidr, block)
assert {"port": 443, "protocol": "TCP"} in store["spec"]["egress"][0]["ports"]

private = [
    d for d in eso.values()
    if any(
        (peer.get("ipBlock") or {}).get("cidr") == "10.40.8.9/32"
        for rule in d["spec"].get("egress") or []
        for peer in rule.get("to") or []
    )
]
assert private, "secretStoreCidrs private endpoint missing"
assert {"port": 443, "protocol": "TCP"} in private[0]["spec"]["egress"][0]["ports"]

webhook = next(
    d for d in eso.values()
    if d["spec"].get("policyTypes") == ["Ingress"]
    and any(
        p.get("port") == 10250
        for rule in d["spec"].get("ingress") or []
        for p in rule.get("ports") or []
    )
)
from_cidrs = [
    (peer.get("ipBlock") or {}).get("cidr")
    for rule in webhook["spec"]["ingress"]
    for peer in rule.get("from") or []
]
assert "172.16.0.0/28" in from_cidrs, from_cidrs

same = [
    d for d in eso.values()
    if any(peer.get("podSelector") == {} for rule in (d["spec"].get("egress") or []) + (d["spec"].get("ingress") or []) for peer in (rule.get("to") or rule.get("from") or []))
]
assert same, "same-namespace allow missing"

if provider == "gcp":
    meta = [
        d for d in eso.values()
        if any(
            (peer.get("ipBlock") or {}).get("cidr") == "169.254.169.254/32"
            for rule in d["spec"].get("egress") or []
            for peer in rule.get("to") or []
        )
    ]
    assert meta, "gcp render missing metadata server egress"
else:
    meta = [
        d for d in eso.values()
        if any(
            (peer.get("ipBlock") or {}).get("cidr") == "169.254.169.254/32"
            for rule in d["spec"].get("egress") or []
            for peer in rule.get("to") or []
        )
    ]
    assert not meta, "azure render should not require the GCE metadata server"

print(f"external-secrets network enabled ok ({provider})")
PY
}

gcp="$tmp/gcp.yaml"
render \
  --set cloud.provider=gcp \
  --set externalSecretsNetwork.enabled=true \
  --set 'externalSecretsNetwork.apiServerCidrs={172.16.0.0/28}' \
  --set 'externalSecretsNetwork.secretStoreCidrs={10.40.8.9/32}' \
  > "$gcp"
check_enabled gcp "$gcp" gcp

azure="$tmp/azure.yaml"
render \
  --set cloud.provider=azure \
  --set externalSecretsNetwork.enabled=true \
  --set 'externalSecretsNetwork.apiServerCidrs={172.16.0.0/28}' \
  --set 'externalSecretsNetwork.secretStoreCidrs={10.40.8.9/32}' \
  > "$azure"
check_enabled azure "$azure" azure

KUBECONFORM="${KUBECONFORM:-$(command -v kubeconform || true)}"
if [ -n "${KUBECONFORM:-}" ]; then
  "${KUBECONFORM}" -strict -ignore-missing-schemas -kubernetes-version 1.31.0 "$gcp" || fail "kubeconform gcp"
  "${KUBECONFORM}" -strict -ignore-missing-schemas -kubernetes-version 1.31.0 "$azure" || fail "kubeconform azure"
fi

pass
