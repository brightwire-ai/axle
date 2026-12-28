#!/usr/bin/env bash
# Keycloak in-cluster on azure (plan unit A9). With split-horizon DNS (axle-platform edge.splitHorizon) the public
# Keycloak hostname resolves to the Keycloak Service, so on azure Pulse egresses to the Keycloak pods in the platform
# namespace on 8443 instead of platform.keycloak.egressCidrs, and the tenant egress proxy admits CONNECT to that host
# ahead of its private-range refusal with an egress rule to the same pods. Pulse keeps its public KEYCLOAK_URL.
# gcp keeps the CIDR rule; inCluster=false on azure restores it there too.
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
cat > "$tmp/v.yaml" <<'YAML'
tenant:
  hostname: example.test
pulse:
  enabled: true
  hostname: example-pulse.example.test
platform:
  keycloak:
    url: https://auth.example.test
    egressCidrs: [198.51.100.7/32]
egress:
  allowlist:
    - class: example
      hosts: [.example.org]
  proxy:
    enabled: true
YAML
az=(--set cloud.provider=azure --set secrets.azure.vaultUrl=https://kv-ax1-t-0123abcd.vault.azure.net
  --set secrets.azure.tenantId=00000000-0000-0000-0000-000000000000 --set secrets.azure.clientId=11111111-1111-1111-1111-111111111111
  --set tenant.azure.clientId=22222222-2222-2222-2222-222222222222 --set tenant.azure.pulseClientId=33333333-3333-3333-3333-333333333333)
render -f "$tmp/v.yaml" > "$tmp/gcp.yaml"
render -f "$tmp/v.yaml" "${az[@]}" > "$tmp/azure.yaml"
render -f "$tmp/v.yaml" "${az[@]}" --set platform.keycloak.inCluster=false > "$tmp/off.yaml"
python3 - "$tmp/gcp.yaml" "$tmp/azure.yaml" "$tmp/off.yaml" <<'PY' || fail "Keycloak egress"
import sys, yaml
load = lambda p: {(d["kind"], d["metadata"]["name"]): d for d in yaml.safe_load_all(open(p)) if d}
G, A, O = (load(p) for p in sys.argv[1:4])
kc = {"to": [{"namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "platform"}},
              "podSelector": {"matchLabels": {"app.kubernetes.io/name": "keycloak"}}}],
      "ports": [{"port": 8443, "protocol": "TCP"}]}
cidr = {"to": [{"ipBlock": {"cidr": "198.51.100.7/32"}}], "ports": [{"port": 443, "protocol": "TCP"}]}
eg = lambda by, n: by[("NetworkPolicy", n)]["spec"]["egress"]
assert cidr in eg(G, "pulse") and kc not in eg(G, "pulse"), eg(G, "pulse")
assert kc in eg(A, "pulse") and cidr not in eg(A, "pulse"), eg(A, "pulse")
assert cidr in eg(O, "pulse") and kc not in eg(O, "pulse"), eg(O, "pulse")
# No ipBlock to the Keycloak CIDR anywhere on azure.
assert not any(b.get("ipBlock", {}).get("cidr") == "198.51.100.7/32" for d in A.values() if d["kind"] == "NetworkPolicy"
               for r in d["spec"].get("egress", []) for b in r.get("to", [])), "no Keycloak CIDR on azure"
# Egress proxy: the Keycloak pods on 8443, CONNECT to the host admitted before deny denied_dst.
assert kc in eg(A, "egress-proxy-egress") and kc not in eg(O, "egress-proxy-egress")
conf = A[("ConfigMap", "egress-proxy")]["data"]["squid.conf"].splitlines()
s = [l.strip() for l in conf]
assert "acl keycloak_in_cluster dstdomain auth.example.test" in s, s
assert s.index("http_access allow CONNECT keycloak_in_cluster") < s.index("http_access deny denied_dst")
assert s.index("http_access deny CONNECT !ssl_ports") < s.index("http_access allow CONNECT keycloak_in_cluster")
assert "keycloak_in_cluster" not in O[("ConfigMap", "egress-proxy")]["data"]["squid.conf"]
ck = lambda by: by[("Deployment", "egress-proxy")]["spec"]["template"]["metadata"]["annotations"]["checksum/config"]
assert ck(A) != ck(O), "the proxy restarts when the Keycloak rule appears"
# Pulse keeps the public issuer base.
cfg = lambda by: {k: v for k, v in by[("ConfigMap", "pulse-config")]["data"].items() if k.startswith("KEYCLOAK_")}
assert cfg(G) == cfg(A) and cfg(A)["KEYCLOAK_URL"] == "https://auth.example.test", (cfg(G), cfg(A))
print("keycloak in-cluster egress ok")
PY
pass
