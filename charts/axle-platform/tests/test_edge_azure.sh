#!/usr/bin/env bash
# Shared edge on the three flavours (plan unit A4): gke keeps the certificate-map Gateway; agc renders the
# Application Gateway for Containers Gateway, ngf the NGINX Gateway Fabric one, both with one https listener
# per hostname carrying a cert-manager Secret, the ClusterIssuer (Azure DNS DNS-01 in the zone, HTTP-01
# elsewhere) and the edge NetworkPolicies. No GKE annotation on azure, no azure object on gcp.
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

cmp -s "${CHART_DIR}/templates/_edge.tpl" "${CHART_DIR}/../axle-spoke/templates/_edge.tpl" \
  || fail "templates/_edge.tpl differs from charts/axle-spoke/templates/_edge.tpl"

az=(--set cloud.provider=azure --set edge.enabled=true --set edge.domain=axle.example.com
  --set edge.certManager.acme.email=ops@example.com
  --set edge.certManager.azureDNS.subscriptionId=00000000-0000-0000-0000-00000000000a
  --set edge.certManager.azureDNS.resourceGroupName=rg-ax1-network
  --set edge.certManager.azureDNS.managedIdentityClientId=11111111-1111-1111-1111-111111111111
  --set 'edge.tenantSlugs={alpha,beta}' --set 'edge.externalHostnames={boards.legacy.example.org}'
  --set 'edge.siteCustomDomains={www.example.org}')
agc=(--set edge.agc.albId=/subscriptions/x/resourceGroups/rg-ax1-network/providers/Microsoft.ServiceNetworking/trafficControllers/agc-ax1
  --set edge.agc.frontendName=fe-ax1 --set 'edge.healthCheckCidrs={10.40.32.0/24}')

# gke: unchanged single-listener Gateway, no cert-manager object.
render --set edge.enabled=true --set edge.certMapName=example-certmap > "$tmp/gke.yaml"
assert_grep 'gatewayClassName: gke-l7-global-external-managed' "$tmp/gke.yaml" "gke class"
assert_not_grep 'kind: ClusterIssuer|cert-manager.io|alb.networking.azure.io|gateway.nginx.org' "$tmp/gke.yaml" "no azure objects on gcp"

render "${az[@]}" "${agc[@]}" > "$tmp/agc.yaml"
render "${az[@]}" --set edge.flavor=ngf \
  --set-json 'edge.ngf.serviceAnnotations={"service.beta.kubernetes.io/azure-pip-name":"pip-ax1-edge","service.beta.kubernetes.io/azure-load-balancer-resource-group":"rg-ax1-network"}' \
  > "$tmp/ngf.yaml"
for f in agc ngf; do assert_not_grep 'networking.gke.io' "$tmp/$f.yaml" "no GKE annotation or CRD on $f"; done

python3 - "$tmp/agc.yaml" "$tmp/ngf.yaml" <<'PY' || fail "agc/ngf Gateway, ClusterIssuer and NetworkPolicies"
import sys, yaml
want = [("https-apex", "axle.example.com", "edge-tls-apex"),
        ("https", "*.axle.example.com", "edge-tls-wildcard"),
        ("https-t-alpha", "*.alpha.axle.example.com", "edge-tls-t-alpha"),
        ("https-t-beta", "*.beta.axle.example.com", "edge-tls-t-beta"),
        ("https-h-boards.legacy.example.org", "boards.legacy.example.org", "edge-tls-h-boards.legacy.example.org"),
        ("https-h-www.example.org", "www.example.org", "edge-tls-h-www.example.org")]
for path, flavor in zip(sys.argv[1:], ("agc", "ngf")):
    docs = [d for d in yaml.safe_load_all(open(path)) if d]
    gw = [d for d in docs if d["kind"] == "Gateway"]
    assert len(gw) == 1, flavor
    gw = gw[0]
    ann = gw["metadata"]["annotations"]
    assert ann["cert-manager.io/cluster-issuer"] == "axle-letsencrypt", ann
    spec = gw["spec"]
    if flavor == "agc":
        assert spec["gatewayClassName"] == "azure-alb-external"
        assert ann["alb.networking.azure.io/alb-id"].endswith("/trafficControllers/agc-ax1"), ann
        assert spec["addresses"] == [{"type": "alb.networking.azure.io/alb-frontend", "value": "fe-ax1"}], spec.get("addresses")
        assert "infrastructure" not in spec
    else:
        assert spec["gatewayClassName"] == "nginx"
        assert "alb.networking.azure.io/alb-id" not in ann and "addresses" not in spec
        assert spec["infrastructure"]["annotations"]["service.beta.kubernetes.io/azure-pip-name"] == "pip-ax1-edge"
    ls = spec["listeners"]
    http = ls[0]
    assert (http["name"], http["protocol"], http["port"]) == ("http", "HTTP", 80), http
    assert http["allowedRoutes"]["namespaces"] == {"from": "Same"} and "hostname" not in http and "tls" not in http
    got = [(l["name"], l["hostname"], l["tls"]["certificateRefs"][0]["name"]) for l in ls[1:]]
    assert got == want, got
    for l in ls[1:]:
        assert l["protocol"] == "HTTPS" and l["port"] == 443, l
        assert l["tls"]["mode"] == "Terminate" and l["tls"]["certificateRefs"][0]["kind"] == "Secret", l
        assert l["allowedRoutes"]["namespaces"] == {"from": "Selector", "selector": {"matchLabels": {"axle.dev/edge": "true"}}}, l
    ci = [d for d in docs if d["kind"] == "ClusterIssuer"]
    assert len(ci) == 1, flavor
    acme = ci[0]["spec"]["acme"]
    assert acme["email"] == "ops@example.com" and acme["server"].startswith("https://acme-v02.api.letsencrypt.org/")
    dns, http01 = acme["solvers"]
    assert dns["selector"] == {"dnsZones": ["axle.example.com"]}, dns
    az = dns["dns01"]["azureDNS"]
    assert az["hostedZoneName"] == "axle.example.com" and az["resourceGroupName"] == "rg-ax1-network", az
    assert az["managedIdentity"] == {"clientID": "11111111-1111-1111-1111-111111111111"}, az
    assert "selector" not in http01, "HTTP-01 is the fallback for names outside the zone"
    assert http01["http01"]["gatewayHTTPRoute"]["parentRefs"] == [{"group": "gateway.networking.k8s.io", "kind": "Gateway", "name": "axle-edge", "namespace": "platform", "sectionName": "http"}]
    nps = {d["metadata"]["name"]: d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"].get("labels", {}).get("axle.dev/component") == "edge"}
    solver = nps["axle-ingress-acme-http01"]["spec"]
    assert solver["podSelector"] == {"matchLabels": {"acme.cert-manager.io/http01-solver": "true"}}
    peers = solver["ingress"][0]["from"]
    if flavor == "agc":
        assert peers == [{"ipBlock": {"cidr": "10.40.32.0/24"}}], peers
        assert "axle-edge-data-plane" not in nps
    else:
        assert peers == [{"podSelector": {"matchLabels": {"gateway.networking.k8s.io/gateway-name": "axle-edge"}}}], peers
        dp = nps["axle-edge-data-plane"]["spec"]
        assert [p["port"] for p in dp["ingress"][0]["ports"]] == [80, 443]
        assert dp["ingress"][1] == {
            "from": [{"namespaceSelector": {"matchLabels": {"axle.dev/edge": "true"}}}],
            "ports": [{"port": 443, "protocol": "TCP"}],
        }, dp["ingress"]
        assert dp["egress"][1]["to"][0]["namespaceSelector"]["matchLabels"] == {"kubernetes.io/metadata.name": "nginx-gateway"}
    # ngf: Gateway-wide response buffers big enough for the Auth.js callback's Set-Cookie headers (U17).
    psp = [d for d in docs if d["kind"] == "ProxySettingsPolicy"]
    if flavor == "agc":
        assert psp == [], psp
    else:
        assert len(psp) == 1, psp
        p = psp[0]
        assert p["apiVersion"] == "gateway.nginx.org/v1alpha1" and p["metadata"]["namespace"] == "platform", p
        assert p["spec"]["targetRefs"] == [{"group": "gateway.networking.k8s.io", "kind": "Gateway", "name": "axle-edge"}], p
        b = p["spec"]["buffering"]
        assert b == {"bufferSize": "32k", "buffers": {"number": 8, "size": "32k"}, "busyBuffersSize": "64k"}, b
PY

# ngf with edge.ngf.proxyBuffers=null: no buffer policy.
render "${az[@]}" --set edge.flavor=ngf --set edge.ngf.proxyBuffers=null > "$tmp/ngf-nobuf.yaml"
assert_not_grep 'kind: ProxySettingsPolicy' "$tmp/ngf-nobuf.yaml" "proxyBuffers=null renders no policy"

# The redirect route stays on the :80 listener on every flavour.
assert_grep 'sectionName: http$' "$tmp/agc.yaml" "redirect on :80 (agc)"

# Guards: wrong cloud, missing Terraform outputs, wildcard outside the zone, duplicates, listener cap.
expect_fail() { local msg=$1; shift; if render "$@" >"$tmp/out" 2>"$tmp/err"; then fail "expected failure: $msg"; fi; grep -q -- "$msg" "$tmp/err" || fail "wrong error for '$msg': $(cat "$tmp/err")"; }
expect_fail 'does not run on cloud.provider gcp' --set edge.enabled=true --set edge.flavor=agc
expect_fail 'does not run on cloud.provider azure' "${az[@]}" "${agc[@]}" --set edge.flavor=gke
expect_fail 'edge.agc.albId' "${az[@]}" --set edge.agc.frontendName=fe-ax1
expect_fail 'edge.healthCheckCidrs' "${az[@]}" "${agc[@]}" --set 'edge.healthCheckCidrs=null'
expect_fail 'without wildcard' "${az[@]}" "${agc[@]}" --set 'edge.externalHostnames={*.example.org}'
expect_fail 'listed twice' "${az[@]}" "${agc[@]}" --set 'edge.externalHostnames={www.example.org}'
slugs=$(seq -f 't%02g' 1 60 | paste -sd, -)
expect_fail 'exceed the 64 listeners' "${az[@]}" "${agc[@]}" --set "edge.tenantSlugs={$slugs}"
expect_fail 'acme.email' "${az[@]}" "${agc[@]}" --set edge.certManager.acme.email=

# cert-manager off: no issuer annotation, no ClusterIssuer, no solver policy (certificates come from elsewhere).
render "${az[@]}" "${agc[@]}" --set edge.certManager.enabled=false > "$tmp/off.yaml"
assert_not_grep '^    cert-manager.io/cluster-issuer:|kind: ClusterIssuer|acme-http01' "$tmp/off.yaml" "certManager.enabled=false"
pass

# External Cloudflare zones validate before production DNS moves; Azure solver remains first,
# HTTP-01 remains the fallback and the token is referenced (never embedded).
render "${az[@]}" --set edge.flavor=ngf --set edge.certManager.cloudflare.enabled=true \
  --set 'edge.certManager.cloudflare.dnsZones={example.org}' > "$tmp/cloudflare.yaml"
python3 - "$tmp/cloudflare.yaml" <<'PY' || fail "Cloudflare DNS-01 solver"
import sys, yaml
ci = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d['kind'] == 'ClusterIssuer')
solvers = ci['spec']['acme']['solvers']
assert len(solvers) == 3
assert 'azureDNS' in solvers[0]['dns01']
assert solvers[1] == {'selector': {'dnsZones': ['example.org']}, 'dns01': {'cloudflare': {'apiTokenSecretRef': {'name': 'cert-manager-cloudflare', 'key': 'api-token'}}}}
assert 'http01' in solvers[2]
PY
if render "${az[@]}" --set edge.flavor=ngf --set edge.certManager.cloudflare.enabled=true > "$tmp/invalid.yaml" 2>&1; then
  fail "Cloudflare enabled without a zone must fail"
fi
if render "${az[@]}" --set edge.flavor=ngf --set edge.certManager.cloudflare.enabled=true \
  --set 'edge.certManager.cloudflare.dnsZones={axle.example.com}' > "$tmp/invalid.yaml" 2>&1; then
  fail "Cloudflare must not take over the Azure zone"
fi
pass
