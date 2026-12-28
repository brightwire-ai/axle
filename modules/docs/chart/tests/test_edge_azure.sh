#!/usr/bin/env bash
# Edge flavours (plan unit A4, templates/_edge.tpl; the same file in every module chart with routes).
# gke: every route names the https listener, health checks and backend timeouts are the GKE CRDs.
# agc: no sectionName, one alb.networking.azure.io/v1 HealthCheckPolicy per GKE one (same path and port) and
# one RoutePolicy per GCPBackendPolicy, on the route. ngf: no sectionName, no health-check object, one
# ProxySettingsPolicy per GCPBackendPolicy. No GKE CRD on azure, no azure CRD on gcp.
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

cmp -s "${CHART_DIR}/templates/_edge.tpl" "${REPO_DIR}/charts/axle-spoke/templates/_edge.tpl" \
  || fail "templates/_edge.tpl differs from charts/axle-spoke/templates/_edge.tpl"

az=(--set cloud.provider=azure --set tenant.azure.clientId=11111111-1111-1111-1111-111111111111
  --set secrets.azure.tenantId=00000000-0000-0000-0000-000000000000 --set-string 'database.sslCa=-----BEGIN CERTIFICATE-----')
render > "$tmp/gke.yaml"
render "${az[@]}" > "$tmp/agc.yaml"
render "${az[@]}" --set edge.flavor=ngf > "$tmp/ngf.yaml"
assert_not_grep 'alb.networking.azure.io|gateway.nginx.org' "$tmp/gke.yaml" "no azure CRD on gcp"
for f in agc ngf; do assert_not_grep 'networking.gke.io' "$tmp/$f.yaml" "no GKE CRD on $f"; done

python3 - "$tmp/gke.yaml" "$tmp/agc.yaml" "$tmp/ngf.yaml" <<'PY' || fail "flavour renders"
import sys, yaml
gke, agc, ngf = ([d for d in yaml.safe_load_all(open(p)) if d] for p in sys.argv[1:])
kinds = lambda docs, k: {d["metadata"]["name"]: d for d in docs if d["kind"] == k}
routes = kinds(gke, "HTTPRoute")
assert routes, "the sample values put the module on the edge"
assert all(r["spec"]["parentRefs"][0]["sectionName"] == "https" for r in routes.values())
hc = kinds(gke, "HealthCheckPolicy")
bp = kinds(gke, "GCPBackendPolicy")
assert hc and all(h["apiVersion"] == "networking.gke.io/v1" for h in hc.values())
for docs, flavor in ((agc, "agc"), (ngf, "ngf")):
    r2 = kinds(docs, "HTTPRoute")
    assert set(r2) == set(routes), (flavor, sorted(r2))
    assert all("sectionName" not in r["spec"]["parentRefs"][0] for r in r2.values()), flavor
    h2 = kinds(docs, "HealthCheckPolicy")
    if flavor == "ngf":
        assert h2 == {}, sorted(h2)
    else:
        assert set(h2) == set(hc), sorted(h2)
        for name, h in h2.items():
            g = hc[name]["spec"]
            assert h["apiVersion"] == "alb.networking.azure.io/v1"
            assert h["spec"]["default"]["port"] == g["default"]["config"]["httpHealthCheck"]["port"], name
            assert h["spec"]["default"]["http"]["path"] == g["default"]["config"]["httpHealthCheck"]["requestPath"], name
            assert h["spec"]["targetRef"]["name"] == g["targetRef"]["name"] and h["spec"]["targetRef"]["kind"] == "Service", name
    kind = "RoutePolicy" if flavor == "agc" else "ProxySettingsPolicy"
    b2 = kinds(docs, kind)
    assert set(b2) == set(bp), (flavor, sorted(b2), sorted(bp))
    for name, b in b2.items():
        secs = bp[name]["spec"]["default"]["timeoutSec"]
        target = b["spec"]["targetRef"] if flavor == "agc" else b["spec"]["targetRefs"][0]
        assert target["kind"] == "HTTPRoute" and target["name"] in r2, (name, target)
        if flavor == "agc":
            assert b["spec"]["default"]["timeouts"]["routeTimeout"] == f"{secs}s", b["spec"]
        else:
            assert b["spec"]["timeout"]["read"] == b["spec"]["timeout"]["send"], b["spec"]
PY
render --set edge.flavor=agc >/dev/null 2>&1 && fail "agc on gcp must not render"
pass
