#!/usr/bin/env bash
# Object set, lifecycle states and admission contracts for module-site.
source "$(dirname "$0")/lib.sh"
skip_without_helm
"${HELM}" lint "${CHART_DIR}" -f "${MODULE_DIR}/chart/tests/values-sample.yaml" >/dev/null || fail "helm lint failed"
out=$(mktemp); render > "$out"
assert_eq "$(count_kind Deployment < "$out")" 4 "site-dev, site-prod, and the two build watches"
assert_eq "$(count_kind CronJob < "$out")" 0 "watch replaces the build CronJobs"
assert_eq "$(count_kind Job < "$out")" 3 "two build hooks and verify"
assert_eq "$(count_kind ExternalSecret < "$out")" 1 "cookie secret only while sso is off"
assert_eq "$(count_kind SecretStore < "$out")" 0 "no hub hand-off store while sso is off"
assert_eq "$(count_kind HTTPRoute < "$out")" 2 "dev and prod routes"
assert_eq "$(count_kind Service < "$out")" 3 "site-dev (nginx), site-dev-nginx, site-prod"
assert_eq "$(count_kind NetworkPolicy < "$out")" 6 "dev+prod ingress/egress, build egress, hooks egress"
assert_eq "$(count_kind PersistentVolumeClaim < "$out")" 0 "no PVC"
assert_grep '"site-dev.alpha.spokes.example.com"' "$out" "default dev hostname site-dev.<tenant>"
assert_grep '"www.alpha.spokes.example.com"' "$out" "default prod hostname www.<tenant>"
assert_not_grep 'oauth2-proxy.cfg' "$out" "no oauth2-proxy config while sso is off"
assert_not_grep 'name: module-site-oauth2-proxy' "$out" "no oauth2-proxy ConfigMap while sso is off"
assert_grep 'key: tenant--alpha--SITE_OAUTH2_COOKIE_SECRET' "$out" "cookie secret remoteRef"
assert_grep 'value: "example-alpha-docs"' "$out" "site bucket"
assert_grep 'value: "website/src/main/"' "$out" "dev source prefix"
assert_grep 'value: "website/dev/"' "$out" "dev site prefix"
assert_grep 'value: "website/prod/"' "$out" "prod site prefix"
assert_grep 'value: "website/release.json"' "$out" "release marker"
assert_grep 'value: "website/src/release/"' "$out" "release prefix"
assert_grep 'value: "website/email/"' "$out" "email prefix"
assert_grep 'value: "https://www.alpha.spokes.example.com"' "$out" "SITE_URL for prod"
assert_grep 'value: "https://site-dev.alpha.spokes.example.com"' "$out" "SITE_URL for dev"
assert_grep 'X-Robots-Tag "noindex, nofollow"' "$out" "dev nginx noindex header"
assert_grep 'Strict-Transport-Security "max-age=31536000"' "$out" "prod HSTS without includeSubDomains"
assert_not_grep 'max-age=31536000; includeSubDomains' "$out" "no includeSubDomains on customer-facing prod"
assert_not_grep 'tenant--[a-z]+--[A-Z_]+: ' "$out" "no secret-looking literal"
python3 - "$out" <<'PY0' || fail "build hooks must be Sync hooks in wave -1; verify PostSync"
import sys, yaml
jobs = {d["metadata"]["labels"]["axle.dev/hook"]: d["metadata"]["annotations"] for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Job"}
for k in ("build-dev", "build-prod"):
    assert jobs[k]["argocd.argoproj.io/hook"] == "Sync" and jobs[k]["argocd.argoproj.io/sync-wave"] == "-1", jobs[k]
assert jobs["verify"]["argocd.argoproj.io/hook"] == "PostSync"
PY0
# Admission contracts: digest images, limits, no SA token, non-root, read-only everywhere; per-target env.
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
pods = []
for d in docs:
    if d["kind"] in ("Deployment", "Job"):
        pods.append((d["kind"] + "/" + d["metadata"]["name"], d["spec"]["template"]["spec"]))
    if d["kind"] == "CronJob":
        pods.append(("CronJob/" + d["metadata"]["name"], d["spec"]["jobTemplate"]["spec"]["template"]["spec"]))
assert len(pods) == 7, [p[0] for p in pods]
for name, p in pods:
    assert p.get("automountServiceAccountToken") is False, name
    assert p["serviceAccountName"] == "module-site", name
    assert not any("projected" in v or "persistentVolumeClaim" in v for v in p.get("volumes", [])), name
    for c in p["containers"] + p.get("initContainers", []):
        assert "@sha256:" in c["image"], (name, c["image"])
        assert {"cpu", "memory"} <= set(c["resources"]["limits"]), (name, c["name"])
        sc = c["securityContext"]
        assert sc["runAsNonRoot"] and not sc["allowPrivilegeEscalation"] and sc["capabilities"]["drop"] == ["ALL"], (name, c["name"])
        assert sc["readOnlyRootFilesystem"] is True, (name, c["name"])
deps = {d["metadata"]["name"]: d for d in docs if d["kind"] == "Deployment"}
assert [c["name"] for c in deps["site-dev"]["spec"]["template"]["spec"]["containers"]] == ["nginx", "refresh"], "no gate on dev while sso is off"
assert [c["name"] for c in deps["site-prod"]["spec"]["template"]["spec"]["containers"]] == ["nginx", "refresh"], "prod has no gate"
assert deps["site-dev"]["spec"]["template"]["spec"]["containers"][0]["volumeMounts"][0]["subPath"] == "dev.conf"
assert deps["site-prod"]["spec"]["template"]["spec"]["containers"][0]["volumeMounts"][0]["subPath"] == "prod.conf"
env = {}
for d in docs:
    if d["kind"] == "Job" and d["metadata"]["labels"]["axle.dev/hook"].startswith("build-"):
        env[d["metadata"]["labels"]["axle.dev/hook"]] = {e["name"]: e.get("value") for e in d["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["build-dev"]["SITE_TARGET"] == "dev" and env["build-dev"]["NOINDEX"] == "on" and "RELEASE_MARKER" not in env["build-dev"]
assert env["build-prod"]["SITE_TARGET"] == "prod" and env["build-prod"]["NOINDEX"] == "off" and env["build-prod"]["RELEASE_MARKER"] == "website/release.json"
assert env["build-dev"]["SITE_SOURCE_MAX_OBJECTS"] == "5000" and env["build-dev"]["SITE_SOURCE_MAX_OBJECT_BYTES"] == "33554432" and env["build-dev"]["SITE_SOURCE_MAX_TOTAL_BYTES"] == "536870912"
assert env["build-prod"]["SITE_SOURCE_MAX_OBJECTS"] == "5000"
assert "SITE_WATCH_SECONDS" not in env["build-dev"] and "SITE_WATCH_SECONDS" not in env["build-prod"], "sync hooks stay one-shot"
watches = {d["metadata"]["name"]: d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"].startswith("site-build-")}
assert sorted(watches) == ["site-build-dev", "site-build-prod"]
for name, d in watches.items():
    spec = d["spec"]["template"]["spec"]
    assert spec["restartPolicy"] == "Always" and d["spec"]["strategy"]["type"] == "Recreate", name
    wenv = {e["name"]: e.get("value") for e in spec["containers"][0]["env"]}
    assert wenv["SITE_WATCH_SECONDS"] == "30" and wenv["SITE_DEBOUNCE_SECONDS"] == "10" and wenv["SITE_FULL_CHECK_SECONDS"] == "900", name
    assert wenv["SITE_PUBLISH_MARKER"] == ("website/src/main/.published" if name.endswith("-dev") else "website/release.published"), wenv["SITE_PUBLISH_MARKER"]
    assert d["spec"]["selector"]["matchLabels"]["axle.dev/site-target"] == name[len("site-build-"):]
assert env["build-prod"]["BRAND_BUCKET"] == "example-alpha-dashboards"
svc = {d["metadata"]["name"]: d for d in docs if d["kind"] == "Service"}
assert svc["site-dev"]["spec"]["ports"][0] == {"name": "nginx", "port": 8080, "protocol": "TCP", "targetPort": "http"}, svc["site-dev"]["spec"]["ports"]
assert svc["site-dev-nginx"]["spec"]["ports"][0]["port"] == 8080 and svc["site-prod"]["spec"]["ports"][0]["port"] == 8080
routes = {d["metadata"]["name"]: d for d in docs if d["kind"] == "HTTPRoute"}
assert routes["site-dev"]["spec"]["rules"][0]["backendRefs"][0]["port"] == 8080
assert routes["site-prod"]["spec"]["rules"][0]["backendRefs"][0]["port"] == 8080
ing = {d["metadata"]["name"]: d for d in docs if d["kind"] == "NetworkPolicy"}
assert ing["module-site-dev-ingress"]["spec"]["ingress"][0]["ports"][0]["port"] == 8080
assert ing["module-site-prod-ingress"]["spec"]["ingress"][0]["ports"][0]["port"] == 8080
verify = [d for d in docs if d["kind"] == "Job" and d["metadata"]["labels"]["axle.dev/hook"] == "verify"][0]
venv = {e["name"]: e.get("value") for e in verify["spec"]["template"]["spec"]["containers"][0]["env"]}
assert venv["PROD_HOSTNAME"] == "www.alpha.spokes.example.com" and venv["DEV_HOSTNAME"] == "site-dev.alpha.spokes.example.com"
assert venv["SSO_ENABLED"] == "false", venv["SSO_ENABLED"]
assert venv["DEV_URL"].endswith(":8080") and venv["DEV_NGINX_URL"].endswith(":8080"), (venv["DEV_URL"], venv["DEV_NGINX_URL"])
print("admission contracts ok")
PY
# sso.enabled=true restores the gate: oauth2-proxy on the dev pod, the dev Service and route on the gate
# port, the OIDC hand-off objects back.
render --set sso.enabled=true > "$out"
assert_eq "$(count_kind ExternalSecret < "$out")" 2 "cookie secret, oidc hand-off"
assert_eq "$(count_kind SecretStore < "$out")" 1 "hub hand-off store"
assert_grep 'oidc_issuer_url = "https://auth.example.com/realms/client-alpha"' "$out" "issuer derived from platform.keycloak.url and slug"
assert_grep 'redirect_url = "https://site-dev.alpha.spokes.example.com/oauth2/callback"' "$out" "oauth2-proxy redirect"
assert_grep 'client_id = "site"' "$out" "oidc client site"
assert_grep 'key: tenant--alpha--keycloak-client-site' "$out" "hand-off Secret name"
python3 - "$out" <<'PYS' || fail "gated dev objects wrong"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
deps = {d["metadata"]["name"]: d for d in docs if d["kind"] == "Deployment"}
assert [c["name"] for c in deps["site-dev"]["spec"]["template"]["spec"]["containers"]] == ["nginx", "refresh", "oauth2-proxy"], "gate on the dev pod"
svc = {d["metadata"]["name"]: d for d in docs if d["kind"] == "Service"}
assert svc["site-dev"]["spec"]["ports"][0] == {"name": "proxy", "port": 4180, "protocol": "TCP", "targetPort": "proxy"}, svc["site-dev"]["spec"]["ports"]
routes = {d["metadata"]["name"]: d for d in docs if d["kind"] == "HTTPRoute"}
assert routes["site-dev"]["spec"]["rules"][0]["backendRefs"][0]["port"] == 4180, "dev route on the gate port"
ing = {d["metadata"]["name"]: d for d in docs if d["kind"] == "NetworkPolicy"}
assert ing["module-site-dev-ingress"]["spec"]["ingress"][0]["ports"][0]["port"] == 4180, "edge reaches the gate port"
verify = [d for d in docs if d["kind"] == "Job" and d["metadata"]["labels"]["axle.dev/hook"] == "verify"][0]
venv = {e["name"]: e.get("value") for e in verify["spec"]["template"]["spec"]["containers"][0]["env"]}
assert venv["SSO_ENABLED"] == "true", venv["SSO_ENABLED"]
assert venv["DEV_URL"].endswith(":4180") and venv["DEV_NGINX_URL"].endswith(":8080"), (venv["DEV_URL"], venv["DEV_NGINX_URL"])
PYS
# sso true→false: port name per mode, and the edge Service plus its health check before the Deployment.
# The HTTPRoute stays at wave 5 so a first install does not attach the NEG before the pod probes pass.
off=$(mktemp); on=$(mktemp)
render > "$off"
render --set sso.enabled=true > "$on"
python3 - "$off" "$on" <<'PYW' || fail "site-dev rollout waves or port merge"
import sys, yaml
def docs(path):
    return [d for d in yaml.safe_load_all(open(path)) if d]
def wave(d):
    return int(d["metadata"]["annotations"]["argocd.argoproj.io/sync-wave"])
def by(ds, kind):
    return {d["metadata"]["name"]: d for d in ds if d["kind"] == kind}
for path in sys.argv[1:]:
    ds = docs(path)
    dep = by(ds, "Deployment")["site-dev"]
    svc = by(ds, "Service")
    route = by(ds, "HTTPRoute")["site-dev"]
    hc = by(ds, "HealthCheckPolicy")["site-dev"]
    assert wave(dep) == 0, wave(dep)
    # Service, then its health check, both before the Deployment. Other Services and the route stay at 5.
    assert wave(svc["site-dev"]) < wave(hc) <= wave(dep), (wave(svc["site-dev"]), wave(hc), wave(dep))
    assert wave(route) == 5 and wave(svc["site-dev-nginx"]) == 5 and wave(svc["site-prod"]) == 5
    assert wave(by(ds, "HealthCheckPolicy")["site-prod"]) == 5
    assert len(svc["site-dev"]["spec"]["ports"]) == 1
    # Not a hook: a first install still applies it as a normal resource.
    assert "argocd.argoproj.io/hook" not in svc["site-dev"]["metadata"].get("annotations", {})
    assert "argocd.argoproj.io/hook" not in hc["metadata"].get("annotations", {})
off_ports = by(docs(sys.argv[1]), "Service")["site-dev"]["spec"]["ports"]
on_ports = by(docs(sys.argv[2]), "Service")["site-dev"]["spec"]["ports"]
assert off_ports[0]["name"] != on_ports[0]["name"] and off_ports[0]["port"] != on_ports[0]["port"]
# The apply that keeps both ports (merge key is the port number) must still have unique names.
# The live object from the previous chart is named http on whichever port that mode used.
def merged_names(live, desired):
    by_port = {p["port"]: p["name"] for p in live}
    for p in desired:
        by_port[p["port"]] = p["name"]
    names = list(by_port.values())
    assert len(names) == len(set(names)), names
for live in (
    [{"name": "http", "port": 4180}],
    [{"name": "http", "port": 8080}],
    on_ports,
):
    merged_names(live, off_ports)
for live in (
    [{"name": "http", "port": 8080}],
    [{"name": "http", "port": 4180}],
    off_ports,
):
    merged_names(live, on_ports)
print("site-dev port transition and waves ok")
PYW
rm -f "$off" "$on"
# dev disabled: prod only, no gate objects (the OIDC hand-off would hold the sync until the realm client exists).
render --set site.dev.enabled=false > "$out"
assert_eq "$(count_kind Deployment < "$out")" 2 "prod site and its build watch"
assert_eq "$(count_kind SecretStore < "$out")" 0 "no hand-off store without the dev target"
assert_eq "$(count_kind ExternalSecret < "$out")" 1 "cookie secret only"
assert_not_grep 'oauth2-proxy.cfg' "$out" "no oauth2-proxy config without the dev target"
assert_grep '"www.alpha.spokes.example.com"' "$out" "prod route present"
# prod disabled: dev only.
render --set site.prod.enabled=false > "$out"
assert_eq "$(count_kind Deployment < "$out")" 2 "dev site and its build watch"
assert_eq "$(count_kind HTTPRoute < "$out")" 1 "one route"
assert_eq "$(count_kind CronJob < "$out")" 0 "watch replaces the dev CronJob"
# Custom prod hostname and prefix.
render --set site.prod.hostname=www.example.org --set site.prefix=web > "$out"
assert_grep '"www.example.org"' "$out" "custom prod hostname"
assert_grep 'value: "https://www.example.org"' "$out" "SITE_URL follows the prod hostname"
assert_grep 'value: "web/prod/"' "$out" "prefix normalised with a trailing slash"
# Custom domains (plan 3.8.1): canonical = first www.* domain; apex redirected at the edge; default hostname served (serve) or redirected (redirect).
render --set 'site.prod.domains={example.org,www.example.org}' > "$out"
assert_eq "$(count_kind HTTPRoute < "$out")" 3 "dev, prod and prod-redirect routes"
assert_eq "$(count_kind HealthCheckPolicy < "$out")" 2 "no health check for the redirect route"
assert_grep 'value: "https://www.example.org"' "$out" "SITE_URL follows the canonical custom domain"
python3 - "$out" <<'PY2' || fail "custom domain routes wrong"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
routes = {d["metadata"]["name"]: d for d in docs if d["kind"] == "HTTPRoute"}
assert routes["site-prod"]["spec"]["hostnames"] == ["www.example.org", "www.alpha.spokes.example.com"], routes["site-prod"]["spec"]["hostnames"]
r = routes["site-prod-redirect"]["spec"]
assert r["hostnames"] == ["example.org"], r["hostnames"]
assert r["rules"] == [{"matches": [{"path": {"type": "PathPrefix", "value": "/"}}], "filters": [{"type": "RequestRedirect", "requestRedirect": {"scheme": "https", "hostname": "www.example.org", "statusCode": 301}}]}], r["rules"]
assert r["parentRefs"][0]["sectionName"] == "https"
verify = [d for d in docs if d["kind"] == "Job" and d["metadata"]["labels"]["axle.dev/hook"] == "verify"][0]
venv = {e["name"]: e.get("value") for e in verify["spec"]["template"]["spec"]["containers"][0]["env"]}
assert venv["PROD_HOSTNAME"] == "www.example.org" and venv["PROD_SERVE_HOSTNAMES"] == "www.example.org,www.alpha.spokes.example.com" and venv["PROD_REDIRECT_HOSTNAMES"] == "example.org", venv
PY2
render --set 'site.prod.domains={example.org,www.example.org}' --set site.prod.defaultHostname=redirect > "$out"
python3 - "$out" <<'PY3' || fail "defaultHostname=redirect wrong"
import sys, yaml
routes = {d["metadata"]["name"]: d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "HTTPRoute"}
assert routes["site-prod"]["spec"]["hostnames"] == ["www.example.org"]
assert routes["site-prod-redirect"]["spec"]["hostnames"] == ["example.org", "www.alpha.spokes.example.com"]
PY3
render --set 'site.prod.domains={example.org}' --set site.prod.canonical=example.org > "$out"
assert_eq "$(count_kind HTTPRoute < "$out")" 2 "apex canonical with nothing to redirect: no redirect route"
assert_grep 'value: "https://example.org"' "$out" "explicit canonical"
! render --set site.prod.defaultHostname=nope >/dev/null 2>&1 || fail "defaultHostname must be serve|redirect"
render --set site.prod.defaultHostname=redirect > "$out"
assert_eq "$(count_kind HTTPRoute < "$out")" 2 "no domains: redirect of the default hostname is a no-op"
# Retired content paths must return a real 301 before nginx's 200 meta-refresh
# fallback; exact matches outrank the production site's / prefix route.
render --set 'site.prod.domains={example.org,www.example.org}' \
  --set 'site.prod.pathRedirects[0].from=/services/' \
  --set 'site.prod.pathRedirects[0].to=/how-we-work/' > "$out"
python3 - "$out" <<'PY4' || fail "prod path redirect route wrong"
import sys, yaml
routes = {d["metadata"]["name"]: d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "HTTPRoute"}
r = routes["site-prod-path-redirects"]["spec"]
assert r["hostnames"] == ["www.example.org", "www.alpha.spokes.example.com", "example.org"], r["hostnames"]
assert r["rules"] == [{"matches": [{"path": {"type": "Exact", "value": "/services/"}}],
                       "filters": [{"type": "RequestRedirect", "requestRedirect": {
                           "scheme": "https", "hostname": "www.example.org",
                           "path": {"type": "ReplaceFullPath", "replaceFullPath": "/how-we-work/"},
                           "statusCode": 301}}]}], r["rules"]
PY4
! render --set 'site.prod.pathRedirects[0].from=/services/' \
  --set 'site.prod.pathRedirects[0].to=https://other.example/' >/dev/null 2>&1 \
  || fail "external path redirect target must be rejected"
# Disabled: replicas 0, no hooks, no route, secrets kept, build watches scaled to zero.
render --set module.enabled=false > "$out"
assert_grep 'replicas: 0' "$out" "disabled scales to zero"
python3 - "$out" <<'PYD' || fail "disabled build watches must stay at zero replicas"
import sys, yaml
deps = {d["metadata"]["name"]: d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment"}
assert deps["site-build-dev"]["spec"]["replicas"] == 0 and deps["site-build-prod"]["spec"]["replicas"] == 0
PYD
# watchSeconds 0 restores the CronJobs and does not run a build Deployment.
render --set site.build.watchSeconds=0 > "$out"
assert_eq "$(count_kind CronJob < "$out")" 2 "CronJobs when the watch is off"
assert_eq "$(count_kind Deployment < "$out")" 2 "no build Deployment when the watch is off"
render --set module.enabled=false --set site.build.watchSeconds=0 > "$out"
assert_grep 'suspend: true' "$out" "CronJobs suspended when the watch is off and the module is disabled"
! render --set site.build.watchSeconds=-1 >/dev/null 2>&1 || fail "watchSeconds below 0 must fail"
! render --set site.build.debounceSeconds=601 >/dev/null 2>&1 || fail "debounceSeconds above 600 must fail"
! render --set site.build.fullCheckSeconds=30 >/dev/null 2>&1 || fail "fullCheckSeconds below 60 must fail"
! render --set site.build.unknownKey=1 >/dev/null 2>&1 || fail "values.schema.json must reject unknown site.build keys"
assert_eq "$(count_kind Job < "$out")" 0 "no hooks while disabled"
assert_eq "$(count_kind HTTPRoute < "$out")" 0 "no route while disabled"
assert_eq "$(count_kind ExternalSecret < "$out")" 1 "cookie secret kept while disabled"
# Uninstall guard.
! render --set module.state=uninstall >/dev/null 2>&1 || fail "uninstall without retainDataUntil must fail"
render --set module.state=uninstall --set module.retainDataUntil=2027-01-31 > "$out"
assert_eq "$(count_kind Deployment < "$out")" 0 "no workload after uninstall"
assert_grep 'retainDataUntil: "2027-01-31"' "$out" "retention marker"
assert_grep 'derivedPrefixes: "website/dev/,website/prod/,website/email/"' "$out" "derived prefixes named"
# Existing-KSA stopgap, drill switch, regulated profile, required values.
render --set serviceAccount.create=false --set serviceAccount.name=module-docs > "$out"
assert_eq "$(count_kind ServiceAccount < "$out")" 0 "no KSA rendered with create=false"
assert_grep 'serviceAccountName: module-docs' "$out" "existing KSA used"
render --set verify.forceFail=true > "$out"; grep -A1 'name: VERIFY_FORCE_FAIL' "$out" | grep -q 'value: "true"' || fail "forceFail not propagated"
render --set tenant.profile=regulated > "$out"; assert_grep 'runtimeClassName: gvisor' "$out" "gvisor"
# WR16 agent preview path: the dev nginx pod carries axle.dev/agent-reachable="true" (the spoke gateway-egress rule
# targets it); prod never; the dev ingress admits the gateway pod on the nginx port. Default is labelled (dev is
# public even with SSO off); agentTools.enabled=false drops it.
agent_label() { # <rendered> <dev: yes|no>
  python3 - "$1" "$2" <<'PY7'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
deps = {d["metadata"]["name"]: d for d in docs if d["kind"] == "Deployment"}
want = sys.argv[2] == "yes"
lbl = lambda n: deps[n]["spec"]["template"]["metadata"]["labels"]
assert (lbl("site-dev").get("axle.dev/agent-reachable") == "true") == want, lbl("site-dev")
assert "axle.dev/agent-reachable" not in lbl("site-prod"), "prod must never be agent-reachable"
for n, d in deps.items():
    assert "axle.dev/agent-reachable" not in d["spec"]["selector"]["matchLabels"], "selector must not change"
    assert "axle.dev/agent-reachable" not in d["metadata"]["labels"], "pod template only"
pol = {d["metadata"]["name"]: d for d in docs if d["kind"] == "NetworkPolicy"}
gw = [r for r in pol["module-site-dev-ingress"]["spec"]["ingress"] if r["from"] == [{"podSelector": {"matchLabels": {"axle.dev/component": "gateway"}}}]]
assert gw and gw[0]["ports"] == [{"port": 8080, "protocol": "TCP"}], gw
assert not any(r["from"] == [{"podSelector": {"matchLabels": {"axle.dev/component": "gateway"}}}] for r in pol["module-site-prod-ingress"]["spec"]["ingress"])
PY7
}
render > "$out"; agent_label "$out" yes || fail "dev nginx agent-reachable by default (dev public, sso off)"
render --set agentTools.enabled=false > "$out"; agent_label "$out" no || fail "agentTools.enabled=false drops the label"
render --set sso.enabled=false > "$out"; agent_label "$out" yes || fail "label stays with sso off (default is labelled)"
render --set sso.enabled=true > "$out"; agent_label "$out" yes || fail "label with the gate on"
render --set sso.enabled=true --set agentTools.enabled=false > "$out"; agent_label "$out" no || fail "agentTools.enabled=false drops the label with the gate on"
render --set sso.enabled=false --set agentTools.enabled=true > "$out"; agent_label "$out" yes || fail "explicit agentTools.enabled=true"
# Prod CSP: baseline unchanged by default (no frame-src); per-tenant extra https origins widen only the listed directives.
render > "$out"
assert_grep "Content-Security-Policy \"default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; img-src 'self' data: https:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'\"" "$out" "baseline CSP"
render --set-json 'site.prod.csp.extraSources={"form-action":["https://formsubmit.co"],"script-src":["https://app.cal.com"],"frame-src":["https://app.cal.com","https://cal.com"]}' > "$out"
assert_grep "form-action 'self' https://formsubmit.co;" "$out" "form-action widened"
assert_grep "script-src 'self' 'unsafe-inline' https://app.cal.com;" "$out" "script-src widened"
assert_grep "connect-src 'self'; frame-src 'self' https://app.cal.com https://cal.com\"" "$out" "frame-src added"
! render --set-json 'site.prod.csp.extraSources={"default-src":["https://x.test"]}' >/dev/null 2>&1 || fail "default-src must not be widenable"
! render --set-json 'site.prod.csp.extraSources={"script-src":["*"]}' >/dev/null 2>&1 || fail "wildcard source must be refused"
! render --set-json "site.prod.csp.extraSources={\"script-src\":[\"'unsafe-eval'\"]}" >/dev/null 2>&1 || fail "keyword source must be refused"
# WR03 dev preview: default rendering keeps X-Frame-Options SAMEORIGIN on dev, DENY on prod, no CORS, no whitelist_domains.
render > "$out"
python3 - "$out" <<'PY5' || fail "default dev/prod frame headers wrong"
import sys, yaml
cm = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "ConfigMap" and d["metadata"]["name"] == "module-site-nginx"][0]["data"]
dev, prod = cm["dev.conf"], cm["prod.conf"]
assert "add_header X-Frame-Options SAMEORIGIN always;" in dev and "frame-ancestors" not in dev, dev
assert "Access-Control-" not in dev and "map $http_origin" not in dev and "Vary" not in dev, dev
assert "add_header X-Frame-Options DENY always;" in prod and "Access-Control-" not in prod and "map " not in prod
PY5
assert_not_grep 'whitelist_domains' "$out" "no whitelist_domains by default"
assert_not_grep 'OPTIONS=' "$out" "no preflight skip route by default"
cp "$out" "${out}.default"
render --set sso.enabled=true \
  --set-json 'site.preview={"frameAncestors":["https://alpha-pulse.spokes.example.com"],"probeOrigins":["https://alpha-pulse.spokes.example.com","https://pulse.example.org:8443"]}' \
  --set-json 'oauth2Proxy.whitelistDomains=["alpha-pulse.spokes.example.com"]' > "$out"
python3 - "$out" "${out}.default" <<'PY6' || fail "dev preview rendering wrong"
import sys, re, yaml
def cms(f):
    return [d for d in yaml.safe_load_all(open(f)) if d and d["kind"] == "ConfigMap"]
cm = {d["metadata"]["name"]: d["data"] for d in cms(sys.argv[1])}
base = {d["metadata"]["name"]: d["data"] for d in cms(sys.argv[2])}
dev, prod = cm["module-site-nginx"]["dev.conf"], cm["module-site-nginx"]["prod.conf"]
assert prod == base["module-site-nginx"]["prod.conf"], "prod.conf must not change"
assert "X-Frame-Options" not in dev, "CSP frame-ancestors replaces X-Frame-Options on dev"
assert "add_header Content-Security-Policy \"frame-ancestors 'self' https://alpha-pulse.spokes.example.com\" always;" in dev, dev
# Probe CORS: an exact-match map on $http_origin, used only inside the manifest location.
m = re.search(r"map \$http_origin \$site_probe_origin \{(.*?)\}", dev, re.S)
assert m, dev
entries = [l.strip() for l in m.group(1).strip().splitlines()]
assert entries == ['default "";', '"https://alpha-pulse.spokes.example.com" "https://alpha-pulse.spokes.example.com";', '"https://pulse.example.org:8443" "https://pulse.example.org:8443";'], entries
loc = re.search(r"location = /\.manifest\.json \{(.*?)\n        \}", dev, re.S)
assert loc, dev
body = loc.group(1)
for h in ("add_header Access-Control-Allow-Origin $site_probe_origin always;",
          "add_header Access-Control-Allow-Credentials $site_probe_credentials always;",
          "add_header Vary Origin always;",
          "add_header X-Robots-Tag \"noindex, nofollow\" always;",
          "add_header Content-Security-Policy \"frame-ancestors 'self' https://alpha-pulse.spokes.example.com\" always;"):
    assert h in body, (h, body)
assert "if ($request_method = OPTIONS)" in body and "return 204;" in body, body
outside = dev.replace(loc.group(0), "")
assert "Access-Control-" not in outside and "Vary" not in outside, "CORS only on the manifest location"
cfg = cm["module-site-oauth2-proxy"]["oauth2-proxy.cfg"]
assert 'whitelist_domains = ["alpha-pulse.spokes.example.com"]' in cfg, cfg
assert 'skip_auth_routes = ["^/healthz$","OPTIONS=^/\\\\.manifest\\\\.json$"]' in cfg, cfg
verify = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Job" and d["metadata"]["labels"].get("axle.dev/hook") == "verify"][0]
venv = {e["name"]: e.get("value") for e in verify["spec"]["template"]["spec"]["containers"][0]["env"]}
assert venv["DEV_FRAME_ANCESTORS"] == "https://alpha-pulse.spokes.example.com", venv
assert venv["DEV_PROBE_ORIGINS"] == "https://alpha-pulse.spokes.example.com https://pulse.example.org:8443", venv
print("dev preview ok")
PY6
rm -f "${out}.default"
# frameAncestors alone: no CORS block; probeOrigins alone: SAMEORIGIN kept.
render --set-json 'site.preview.frameAncestors=["https://alpha-pulse.spokes.example.com"]' > "$out"
assert_not_grep 'Access-Control-' "$out" "no CORS without probeOrigins"
assert_not_grep 'add_header X-Frame-Options SAMEORIGIN' "$out" "frame-ancestors replaces SAMEORIGIN"
render --set-json 'site.preview.probeOrigins=["https://alpha-pulse.spokes.example.com"]' > "$out"
assert_grep 'add_header X-Frame-Options SAMEORIGIN' "$out" "SAMEORIGIN kept without frameAncestors"
# shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
assert_grep 'Access-Control-Allow-Origin \$site_probe_origin' "$out" "CORS with probeOrigins"
assert_grep 'map_hash_bucket_size 256;' "$out" "map bucket fits long Pulse origins"
# Validation: https origins without path; hosts only in whitelist_domains; no wildcards anywhere.
for bad in '["*"]' '["https://*.example.com"]' '["http://alpha-pulse.example.com"]' '["https://alpha-pulse.example.com/website"]' '["https://alpha-pulse.example.com/"]' "[\"'none'\"]" '["https://a.example.com https://b.example.com"]'; do
  ! render --set-json "site.preview.frameAncestors=$bad" >/dev/null 2>&1 || fail "frameAncestors $bad must be refused"
  ! render --set-json "site.preview.probeOrigins=$bad" >/dev/null 2>&1 || fail "probeOrigins $bad must be refused"
done
for bad in '["*"]' '["*.example.com"]' '[".example.com"]' '["https://alpha-pulse.example.com"]' '["alpha-pulse.example.com/x"]'; do
  # The gate config (and its host check) renders only when sso.enabled is true.
  ! render --set sso.enabled=true --set-json "oauth2Proxy.whitelistDomains=$bad" >/dev/null 2>&1 || fail "whitelistDomains $bad must be refused"
done
! render --set site.bucket= >/dev/null 2>&1 || fail "site.bucket must be required"
! render --set sso.enabled=true --set tenant.hostname= >/dev/null 2>&1 || fail "hostname must be required (oauth2-proxy redirect)"
# Nested add_header replaces inherited headers: every location that sets a header must repeat the full set,
# including /_astro/ (Cache-Control) and the credentialed manifest location.
render > "$out"
python3 - "$out" <<'PY7' || fail "nginx locations must send the full security header set"
import re, sys, yaml
cm = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "ConfigMap" and d["metadata"]["name"] == "module-site-nginx"][0]["data"]

def locations(conf):
    out = []
    for m in re.finditer(r"location\s+([^{]+)\{", conf):
        start = m.end()
        depth = 1
        i = start
        while i < len(conf) and depth:
            if conf[i] == "{":
                depth += 1
            elif conf[i] == "}":
                depth -= 1
            i += 1
        out.append((m.group(1).strip(), conf[start:i - 1]))
    return out

def assert_headers(label, body, required):
    missing = [h for h in required if h not in body]
    assert not missing, (label, missing, body)

dev_required = [
    "add_header X-Content-Type-Options nosniff always;",
    "add_header Referrer-Policy strict-origin-when-cross-origin always;",
    "add_header X-Frame-Options SAMEORIGIN always;",
    'add_header X-Robots-Tag "noindex, nofollow" always;',
]
prod_required = [
    "add_header X-Content-Type-Options nosniff always;",
    "add_header Referrer-Policy strict-origin-when-cross-origin always;",
    "add_header X-Frame-Options DENY always;",
    'add_header Strict-Transport-Security "max-age=31536000" always;',
    'add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;',
    'add_header Content-Security-Policy "default-src \'self\';',
]
for name, conf, required in (("dev.conf", cm["dev.conf"], dev_required), ("prod.conf", cm["prod.conf"], prod_required)):
    astro = [body for spec, body in locations(conf) if spec == "/_astro/"]
    assert astro, (name, "missing /_astro/ location")
    assert_headers(f"{name} /_astro/", astro[0], required)
    for spec, body in locations(conf):
        if "add_header" in body:
            assert_headers(f"{name} location {spec}", body, required)
print("nginx location headers ok")
PY7
pass
