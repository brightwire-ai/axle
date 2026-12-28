#!/usr/bin/env bash
# Pulse render in-cluster on Azure NGF (split-horizon DNS, edge.splitHorizon): when cloud.provider=azure,
# edge.flavor=ngf, gateway.browser is enabled and pulse.enabled=true, the Pulse public hostname resolves to the NGF
# edge Service in edge.gateway.namespace. The egress proxy's browse port admits CONNECT on 443 to pulse.hostname
# ahead of denied_dst (while keeping the main proxy port denied) with an egress rule to edge.gatewayPodLabels on 443.
# gcp, agc, browser off, pulse off, and pulse.inCluster=false omit both the Squid rule and the 443 egress rule.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

img=registry.example.com/axle/browser@sha256:1111111111111111111111111111111111111111111111111111111111111111
cat > "$tmp/v.yaml" <<YAML
tenant:
  hostname: example.test
pulse:
  enabled: true
  hostname: example-pulse.example.test
platform:
  keycloak:
    url: https://auth.example.test
egress:
  allowlist:
    - class: example
      hosts: [.example.org]
  proxy:
    enabled: true
images:
  browser: $img
YAML

az=(--set cloud.provider=azure --set secrets.azure.vaultUrl=https://kv-ax1-t-0123abcd.vault.azure.net
  --set secrets.azure.tenantId=00000000-0000-0000-0000-000000000000 --set secrets.azure.clientId=11111111-1111-1111-1111-111111111111
  --set tenant.azure.clientId=22222222-2222-2222-2222-222222222222 --set tenant.azure.pulseClientId=33333333-3333-3333-3333-333333333333
  --set-json 'edge.gatewayPodLabels={"gateway.networking.k8s.io/gateway-name":"axle-edge"}')

render -f "$tmp/v.yaml" > "$tmp/gcp.yaml"
render -f "$tmp/v.yaml" "${az[@]}" --set edge.flavor=agc > "$tmp/agc.yaml"
render -f "$tmp/v.yaml" "${az[@]}" --set edge.flavor=ngf > "$tmp/ngf.yaml"
render -f "$tmp/v.yaml" "${az[@]}" --set edge.flavor=ngf --set gateway.browser.webAccess=allowlist > "$tmp/ngf-allowlist.yaml"
render -f "$tmp/v.yaml" "${az[@]}" --set edge.flavor=ngf --set pulse.inCluster=false > "$tmp/off.yaml"
render -f "$tmp/v.yaml" "${az[@]}" --set edge.flavor=ngf --set gateway.browser.enabled=false > "$tmp/nobrowser.yaml"
render -f "$tmp/v.yaml" "${az[@]}" --set edge.flavor=ngf --set pulse.enabled=false > "$tmp/nopulse.yaml"

python3 - "$tmp/gcp.yaml" "$tmp/agc.yaml" "$tmp/ngf.yaml" "$tmp/ngf-allowlist.yaml" "$tmp/off.yaml" "$tmp/nobrowser.yaml" "$tmp/nopulse.yaml" <<'PY' || fail "NGF Pulse in-cluster egress"
import sys, yaml
load = lambda p: {(d["kind"], d["metadata"]["name"]): d for d in yaml.safe_load_all(open(p)) if d}
G, A, N, NA, O, NB, NP = (load(p) for p in sys.argv[1:8])

ngf_peer = {
    "to": [{
        "namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "platform"}},
        "podSelector": {"matchLabels": {"gateway.networking.k8s.io/gateway-name": "axle-edge"}},
    }],
    "ports": [{"port": 443, "protocol": "TCP"}],
}

for name, by in (("gcp", G), ("agc", A), ("off", O), ("no-browser", NB), ("no-pulse", NP)):
    conf = by[("ConfigMap", "egress-proxy")]["data"]["squid.conf"]
    assert "pulse_in_cluster" not in conf, f"{name} must not admit pulse_in_cluster"
    eg = by[("NetworkPolicy", "egress-proxy-egress")]["spec"]["egress"]
    assert ngf_peer not in eg, f"{name} must not open port 443 to NGF data plane: {eg}"

for name, by in (("ngf-open", N), ("ngf-allowlist", NA)):
    eg = by[("NetworkPolicy", "egress-proxy-egress")]["spec"]["egress"]
    assert ngf_peer in eg, f"{name} must open port 443 to NGF data plane: {eg}"
    lines = [l.strip() for l in by[("ConfigMap", "egress-proxy")]["data"]["squid.conf"].splitlines() if l.strip()]
    assert lines.count("acl browse_port myportname browse") == 1, f"{name} duplicate browse_port ACL: {lines}"
    assert "acl pulse_in_cluster dstdomain example-pulse.example.test" in lines, lines
    allow = "http_access allow browse_port CONNECT pulse_in_cluster"
    assert allow in lines, f"{name} missing {allow}: {lines}"
    assert lines.index("http_access deny CONNECT !ssl_ports") < lines.index(allow) < lines.index("http_access deny denied_dst"), lines
    assert "http_access allow CONNECT pulse_in_cluster" not in lines, f"{name} must scope rule to browse_port only"

ck = lambda by: by[("Deployment", "egress-proxy")]["spec"]["template"]["metadata"]["annotations"]["checksum/config"]
assert ck(N) != ck(O), "egress-proxy must restart when pulse.inCluster changes"
for name, by in (("gcp", G), ("agc", A), ("ngf-open", N), ("ngf-allowlist", NA), ("off", O), ("no-browser", NB), ("no-pulse", NP)):
    conf = by[("ConfigMap", "egress-proxy")]["data"]["squid.conf"]
    assert "drawio_in_cluster" not in conf, f"{name} must not admit drawio_in_cluster when drawioEditor is disabled"
    assert "own_drawio" not in conf, f"{name} must not admit own_drawio when drawioEditor is disabled"
print("ngf pulse render in-cluster ok")
PY

dimg=registry.example.com/axle/drawio-editor@sha256:2222222222222222222222222222222222222222222222222222222222222222
drawio=(--set drawioEditor.enabled=true --set drawioEditor.hostname=example-drawio.example.test --set images.drawioEditor="$dimg")
render -f "$tmp/v.yaml" "${drawio[@]}" --set gateway.browser.webAccess=allowlist > "$tmp/d-gcp-allowlist.yaml"
render -f "$tmp/v.yaml" "${az[@]}" --set edge.flavor=agc "${drawio[@]}" --set gateway.browser.webAccess=allowlist > "$tmp/d-agc-allowlist.yaml"
render -f "$tmp/v.yaml" "${az[@]}" --set edge.flavor=ngf "${drawio[@]}" > "$tmp/d-ngf.yaml"
render -f "$tmp/v.yaml" "${az[@]}" --set edge.flavor=ngf "${drawio[@]}" --set gateway.browser.webAccess=allowlist > "$tmp/d-ngf-allowlist.yaml"
render -f "$tmp/v.yaml" "${az[@]}" --set edge.flavor=ngf "${drawio[@]}" --set pulse.enabled=false > "$tmp/d-ngf-nopulse.yaml"
render -f "$tmp/v.yaml" "${az[@]}" --set edge.flavor=ngf "${drawio[@]}" --set pulse.inCluster=false > "$tmp/d-ngf-off.yaml"
render -f "$tmp/v.yaml" "${az[@]}" --set edge.flavor=ngf "${drawio[@]}" --set gateway.browser.enabled=false > "$tmp/d-ngf-nobrowser.yaml"

python3 - "$tmp/ngf.yaml" "$tmp/d-gcp-allowlist.yaml" "$tmp/d-agc-allowlist.yaml" "$tmp/d-ngf.yaml" "$tmp/d-ngf-allowlist.yaml" "$tmp/d-ngf-nopulse.yaml" "$tmp/d-ngf-off.yaml" "$tmp/d-ngf-nobrowser.yaml" <<'PY' || fail "drawioEditor egress proxy"
import sys, yaml
load = lambda p: {(d["kind"], d["metadata"]["name"]): d for d in yaml.safe_load_all(open(p)) if d}
BASE, DG, DA, DN, DNA, DNP, DO, DNB = (load(p) for p in sys.argv[1:9])

ngf_peer = {
    "to": [{
        "namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "platform"}},
        "podSelector": {"matchLabels": {"gateway.networking.k8s.io/gateway-name": "axle-edge"}},
    }],
    "ports": [{"port": 443, "protocol": "TCP"}],
}

for name, by in (("gcp-allowlist", DG), ("agc-allowlist", DA), ("ngf-off", DO), ("ngf-no-browser", DNB)):
    conf = by[("ConfigMap", "egress-proxy")]["data"]["squid.conf"]
    assert "drawio_in_cluster" not in conf, f"{name} must not admit drawio_in_cluster"

for name, by in (("ngf-open", DN), ("ngf-allowlist", DNA), ("ngf-no-pulse", DNP)):
    eg = by[("NetworkPolicy", "egress-proxy-egress")]["spec"]["egress"]
    assert ngf_peer in eg, f"{name} must open port 443 to NGF data plane: {eg}"
    lines = [l.strip() for l in by[("ConfigMap", "egress-proxy")]["data"]["squid.conf"].splitlines() if l.strip()]
    assert "acl drawio_in_cluster dstdomain example-drawio.example.test" in lines, lines
    allow = "http_access allow browse_port CONNECT drawio_in_cluster"
    assert allow in lines, f"{name} missing {allow}: {lines}"
    assert lines.index("http_access deny CONNECT !ssl_ports") < lines.index(allow) < lines.index("http_access deny denied_dst"), lines
    assert "http_access allow CONNECT drawio_in_cluster" not in lines, f"{name} must scope rule to browse_port only"

for name, by in (("gcp-allowlist", DG), ("agc-allowlist", DA), ("ngf-allowlist", DNA)):
    lines = [l.strip() for l in by[("ConfigMap", "egress-proxy")]["data"]["squid.conf"].splitlines() if l.strip()]
    assert "acl own_drawio dstdomain example-drawio.example.test" in lines, lines
    allow = "http_access allow browse_port own_drawio"
    assert allow in lines, f"{name} missing {allow}: {lines}"
    assert lines.index("http_access deny denied_dst") < lines.index(allow), lines

ck = lambda by: by[("Deployment", "egress-proxy")]["spec"]["template"]["metadata"]["annotations"]["checksum/config"]
assert ck(DN) != ck(BASE), "egress-proxy must restart when drawioEditor.enabled toggles on"
print("ngf drawioEditor egress ok")
PY
pass
