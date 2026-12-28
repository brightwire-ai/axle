#!/usr/bin/env bash
# Edge flavours (plan unit A4, templates/_edge.tpl). gke: routes name the https listener and the gateway and
# Pulse Services carry the GKE HealthCheckPolicy. agc: no sectionName (one listener per hostname on the
# platform Gateway), the alb.networking.azure.io/v1 HealthCheckPolicy with the same path, port and thresholds.
# ngf: no sectionName and no health-check object. No GKE CRD on azure, no azure CRD on gcp. On azure the
# tenant egress proxy admits the Keycloak host (an AGC frontend has no stable address for a CIDR rule).
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

cat > "$tmp/edge.yaml" <<'YAML'
tenant:
  hostname: example.test
pulse:
  enabled: true
  hostname: example-pulse.example.test
gateway:
  channels:
    msteams:
      enabled: true
edge:
  redirects:
    - from: boards.legacy.example.com
      to: example-boards.example.test
  rewrites:
    - hostname: exhibit.example.test
      service: pulse
      replacePrefix: /kiosk/exhibit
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

render -f "$tmp/edge.yaml" > "$tmp/gke.yaml"
render -f "$tmp/edge.yaml" "${az[@]}" > "$tmp/agc.yaml"
render -f "$tmp/edge.yaml" "${az[@]}" --set edge.flavor=ngf > "$tmp/ngf.yaml"
assert_not_grep 'alb.networking.azure.io|gateway.nginx.org' "$tmp/gke.yaml" "no azure CRD on gcp"
for f in agc ngf; do assert_not_grep 'networking.gke.io' "$tmp/$f.yaml" "no GKE CRD on $f"; done

python3 - "$tmp/gke.yaml" "$tmp/agc.yaml" "$tmp/ngf.yaml" <<'PY' || fail "flavour renders"
import sys, yaml
for path, flavor in zip(sys.argv[1:], ("gke", "agc", "ngf")):
    docs = [d for d in yaml.safe_load_all(open(path)) if d]
    routes = [d for d in docs if d["kind"] == "HTTPRoute"]
    assert {r["metadata"]["name"] for r in routes} >= {"gateway", "pulse"} and len(routes) == 4, [r["metadata"]["name"] for r in routes]
    for r in routes:
        ref = r["spec"]["parentRefs"][0]
        assert (ref["name"], ref["namespace"]) == ("axle-edge", "platform"), ref
        if flavor == "gke":
            assert ref["sectionName"] == "https", (flavor, r["metadata"]["name"])
        else:
            assert "sectionName" not in ref, (flavor, r["metadata"]["name"])
    hcps = {d["metadata"]["name"]: d for d in docs if d["kind"] == "HealthCheckPolicy"}
    if flavor == "ngf":
        assert hcps == {}, sorted(hcps)
        continue
    assert set(hcps) == {"gateway", "pulse"}, sorted(hcps)
    gw = hcps["gateway"]
    assert gw["metadata"]["annotations"]["argocd.argoproj.io/sync-wave"] == "-3"
    if flavor == "gke":
        assert gw["apiVersion"] == "networking.gke.io/v1"
        assert gw["spec"]["default"]["config"]["httpHealthCheck"] == {"port": 3737, "requestPath": "/health"}, gw["spec"]
    else:
        assert gw["apiVersion"] == "alb.networking.azure.io/v1"
        d = gw["spec"]["default"]
        assert (d["port"], d["http"]["path"], d["interval"], d["timeout"], d["healthyThreshold"], d["unhealthyThreshold"]) == (3737, "/health", "15s", "5s", 1, 3), d
        assert d["http"]["match"]["statusCodes"] == [{"start": 200, "end": 299}]
        assert gw["spec"]["targetRef"] == {"group": "", "kind": "Service", "name": "gateway", "namespace": "spoke-example"}, gw["spec"]["targetRef"]
        assert hcps["pulse"]["spec"]["default"]["http"]["path"] == "/api/healthz"
    squid = next((d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "egress-proxy"), None)
    if squid is not None:
        conf = squid["data"]["squid.conf"]
        assert ("dstdomain auth.example.com" in conf) == (flavor != "gke"), (flavor, "Keycloak host in the azure allowlist only")
PY
grep -q 'dstdomain auth.example.com' "$tmp/ngf.yaml" || fail "ngf egress proxy admits the Keycloak host"

# A flavour on the wrong cloud fails; the schema refuses unknown flavours.
render -f "$tmp/edge.yaml" --set edge.flavor=agc >/dev/null 2>"$tmp/err" && fail "agc on gcp must not render"
grep -q 'does not run on cloud.provider gcp' "$tmp/err" || fail "flavour/cloud error: $(cat "$tmp/err")"
render -f "$tmp/edge.yaml" "${az[@]}" --set edge.flavor=gke >/dev/null 2>&1 && fail "gke on azure must not render"
render -f "$tmp/edge.yaml" --set edge.flavor=istio >/dev/null 2>&1 && fail "schema must reject edge.flavor istio"
pass
