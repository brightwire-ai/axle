#!/usr/bin/env bash
# Edge on three flavours (plan unit A4). gcp: no edge controller objects, the Argo CD UI keeps the GKE
# HealthCheckPolicy and its sectionName. azure: the axle-edge AppProject, the public OCI repositories,
# cert-manager (Gateway API on, workload identity cert-manager) and the ALB controller (agc, identity
# alb-controller) or NGINX Gateway Fabric plus the pinned Gateway API CRDs (ngf); the UI route names no
# sectionName and its health check follows the flavour.
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

cmp -s "${CHART_DIR}/templates/_edge.tpl" "${CHART_DIR}/../axle-spoke/templates/_edge.tpl" \
  || fail "templates/_edge.tpl differs from charts/axle-spoke/templates/_edge.tpl"

ui=(--set ui.exposeViaEdge=true --set ui.hostname=argocd.example.test)
az=(--set cloud.provider=azure --set registryCredentialRefresher.azure.clientId=11111111-1111-1111-1111-111111111111
  --set registryCredentialRefresher.azure.tenantId=00000000-0000-0000-0000-000000000000
  --set registryCredentialRefresher.azure.registry=example.azurecr.io
  --set edgeControllers.certManager.clientId=33333333-3333-3333-3333-333333333333
  --set edgeControllers.albController.clientId=44444444-4444-4444-4444-444444444444)

render "${ui[@]}" > "$tmp/gke.yaml"
render "${ui[@]}" "${az[@]}" > "$tmp/agc.yaml"
render "${ui[@]}" "${az[@]}" --set edge.flavor=ngf --set edgeControllers.albController.clientId= > "$tmp/ngf.yaml"
assert_not_grep 'project: axle-edge|cert-manager|alb.networking.azure.io|gateway.nginx.org' "$tmp/gke.yaml" "nothing azure on gcp"
for f in agc ngf; do assert_not_grep 'networking.gke.io' "$tmp/$f.yaml" "no GKE CRD on $f"; done

python3 - "$tmp/gke.yaml" "$tmp/agc.yaml" "$tmp/ngf.yaml" <<'PY' || fail "edge controller Applications"
import sys, yaml
def load(p): return [d for d in yaml.safe_load_all(open(p)) if d]
gke, agc, ngf = (load(p) for p in sys.argv[1:])

route = next(d for d in gke if d["kind"] == "HTTPRoute")
assert route["spec"]["parentRefs"][0]["sectionName"] == "https"
hcp = next(d for d in gke if d["kind"] == "HealthCheckPolicy")
assert hcp["apiVersion"] == "networking.gke.io/v1" and hcp["spec"]["default"]["config"]["httpHealthCheck"]["port"] == 8080

for docs, flavor in ((agc, "agc"), (ngf, "ngf")):
    # U17: AKS's Admissions Enforcer selector entries never make an edge controller OutOfSync.
    cm = next(d for d in docs if d["kind"] == "Application" and d["metadata"]["name"] == "cert-manager")
    kinds = {i["kind"] for i in cm["spec"]["ignoreDifferences"] if i["group"] == "admissionregistration.k8s.io"}
    assert kinds == {"ValidatingWebhookConfiguration", "MutatingWebhookConfiguration"}, (kinds, flavor)
    assert "kubernetes.azure.com/managedby" in cm["spec"]["ignoreDifferences"][0]["jqPathExpressions"][0], flavor
    assert "RespectIgnoreDifferences=true" in cm["spec"]["syncPolicy"]["syncOptions"], flavor

for docs, flavor in ((agc, "agc"), (ngf, "ngf")):
    route = next(d for d in docs if d["kind"] == "HTTPRoute")
    assert "sectionName" not in route["spec"]["parentRefs"][0], ("one listener per hostname", flavor)
    hcps = [d for d in docs if d["kind"] == "HealthCheckPolicy"]
    if flavor == "agc":
        assert len(hcps) == 1 and hcps[0]["apiVersion"] == "alb.networking.azure.io/v1", hcps
        d = hcps[0]["spec"]["default"]
        assert d["port"] == 8080 and d["http"]["path"] == "/healthz" and d["interval"] == "15s", d
        assert hcps[0]["spec"]["targetRef"] == {"group": "", "kind": "Service", "name": "argocd-server", "namespace": "argocd"}
    else:
        assert hcps == [], "ngf renders no health-check object"
    apps = {d["metadata"]["name"]: d for d in docs if d["kind"] == "Application" and d["spec"]["project"] == "axle-edge"}
    want = {"cert-manager", "alb-controller"} if flavor == "agc" else {"cert-manager", "nginx-gateway-fabric", "gateway-api-crds"}
    assert set(apps) == want, (flavor, sorted(apps))
    cm = apps["cert-manager"]["spec"]
    assert cm["source"]["repoURL"] == "quay.io/jetstack/charts" and cm["source"]["targetRevision"] == "v1.21.2", cm["source"]
    v = cm["source"]["helm"]["valuesObject"]
    assert v["config"]["enableGatewayAPI"] is True and v["crds"]["enabled"] is True, v
    assert v["podLabels"] == {"azure.workload.identity/use": "true"}, v
    assert v["serviceAccount"]["annotations"]["azure.workload.identity/client-id"] == "33333333-3333-3333-3333-333333333333", v
    assert cm["destination"]["namespace"] == "cert-manager"
    for a in apps.values():
        if "chart" in a["spec"]["source"]:
            assert a["metadata"]["annotations"]["axle.dev/chart-digest"].startswith("sha256:"), a["metadata"]
            assert a["metadata"]["annotations"]["argocd.argoproj.io/sync-wave"] == "-15"
    if flavor == "agc":
        alb = apps["alb-controller"]["spec"]
        assert alb["source"]["repoURL"] == "mcr.microsoft.com/application-lb/charts"
        assert alb["source"]["helm"]["valuesObject"]["albController"] == {"namespace": "azure-alb-system", "podIdentity": {"clientID": "44444444-4444-4444-4444-444444444444"}}
        assert alb["destination"]["namespace"] == "azure-alb-system"
    else:
        n = apps["nginx-gateway-fabric"]["spec"]
        assert n["source"]["repoURL"] == "ghcr.io/nginx/charts" and n["destination"]["namespace"] == "nginx-gateway"
        assert n["source"]["helm"]["valuesObject"]["nginxGateway"]["gatewayClassName"] == "nginx"
        crds = apps["gateway-api-crds"]
        assert crds["spec"]["source"]["repoURL"] == "https://github.com/kubernetes-sigs/gateway-api.git"
        assert len(crds["spec"]["source"]["targetRevision"]) == 40, "pinned by commit"
        assert int(crds["metadata"]["annotations"]["argocd.argoproj.io/sync-wave"]) < -15, "CRDs before the controllers"
    proj = next(d for d in docs if d["kind"] == "AppProject" and d["metadata"]["name"] == "axle-edge")
    dests = {x["namespace"] for x in proj["spec"]["destinations"]}
    assert dests == ({"cert-manager", "azure-alb-system"} if flavor == "agc" else {"cert-manager", "nginx-gateway"}), dests
    repos = [d for d in docs if d["kind"] == "Secret" and d["metadata"]["labels"].get("argocd.argoproj.io/secret-type") == "repository"]
    assert {r["stringData"]["url"] for r in repos} == {a["spec"]["source"]["repoURL"] for a in apps.values() if "chart" in a["spec"]["source"]}
    assert all(r["stringData"]["enableOCI"] == "true" and set(r["stringData"]) == {"type", "name", "url", "enableOCI"} for r in repos), "no credentials"
PY

if render "${az[@]}" --set edgeControllers.certManager.clientId= >/dev/null 2>&1; then fail "azure without the cert-manager identity must not render"; fi
if render "${az[@]}" --set edgeControllers.albController.clientId= >/dev/null 2>&1; then fail "agc without the alb-controller identity must not render"; fi
render "${az[@]}" --set edgeControllers.enabled=false > "$tmp/off.yaml"
assert_not_grep 'project: axle-edge|cert-manager' "$tmp/off.yaml" "edgeControllers.enabled=false"
pass
