#!/usr/bin/env bash
# Keycloak in-cluster on azure (plan unit A9). With split-horizon DNS (axle-platform edge.splitHorizon) the public
# Keycloak hostname resolves to the Keycloak Service, so on azure every policy that allowed network.keycloak.cidrs
# names the Keycloak pods in the platform namespace on 8443 instead, and no Keycloak CIDR renders. The OIDC issuer
# the module is configured with stays the public URL. network.keycloak.inCluster=false restores the CIDR rule.
# The Keycloak egress belongs to the oauth2-proxy gate, so every render sets sso.enabled=true (default false).
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
ids=(--set tenant.azure.clientId=11111111-1111-1111-1111-111111111111 --set secrets.azure.tenantId=00000000-0000-0000-0000-000000000000
  --set sso.enabled=true --set-string 'database.sslCa=-----BEGIN CERTIFICATE-----')
render "${ids[@]}" > "$tmp/gcp.yaml"
render "${ids[@]}" --set cloud.provider=azure > "$tmp/azure.yaml"
render "${ids[@]}" --set cloud.provider=azure --set network.keycloak.inCluster=false > "$tmp/off.yaml"
python3 - "$tmp/gcp.yaml" "$tmp/azure.yaml" "$tmp/off.yaml" <<'PY' || fail "Keycloak egress"
import re, sys, yaml
docs = [[d for d in yaml.safe_load_all(open(p)) if d] for p in sys.argv[1:4]]
kc = {"to": [{"namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "platform"}},
              "podSelector": {"matchLabels": {"app.kubernetes.io/name": "keycloak"}}}],
      "ports": [{"port": 8443, "protocol": "TCP"}]}
cidr = {"to": [{"ipBlock": {"cidr": "198.51.100.7/32"}}], "ports": [{"port": 443, "protocol": "TCP"}]}
def with_rule(ds, rule):
    return sorted(d["metadata"]["name"] for d in ds if d["kind"] == "NetworkPolicy" and rule in (d["spec"].get("egress") or []))
gcp, az, off = docs
assert with_rule(gcp, cidr), "the sample values allow the Keycloak CIDR on gcp"
assert with_rule(az, kc) == with_rule(gcp, cidr), (with_rule(az, kc), with_rule(gcp, cidr))
assert not with_rule(az, cidr) and not with_rule(gcp, kc)
assert "198.51.100.7" not in open(sys.argv[2]).read(), "no Keycloak CIDR on azure"
assert with_rule(off, cidr) == with_rule(gcp, cidr) and not with_rule(off, kc)
# The OIDC issuer (and discovery URL) the module is configured with is the public one, unchanged.
pat = re.compile(r'(oidc_issuer_url = .*|OIDC_ISSUER.*|https://[^"]*/realms/[^"]*)')
issuers = lambda p: sorted(set(m.group(0) for m in pat.finditer(open(p).read())))
assert issuers(sys.argv[1]) and issuers(sys.argv[1]) == issuers(sys.argv[2]), (issuers(sys.argv[1]), issuers(sys.argv[2]))
print("keycloak in-cluster egress ok:", ", ".join(with_rule(az, kc)))
PY
pass
