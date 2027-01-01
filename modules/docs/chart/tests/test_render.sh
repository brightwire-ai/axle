#!/usr/bin/env bash
# Object set, lifecycle states and admission contracts for module-docs.
source "$(dirname "$0")/lib.sh"
skip_without_helm
"${HELM}" lint "${CHART_DIR}" -f "${MODULE_DIR}/chart/tests/values-sample.yaml" >/dev/null || fail "helm lint failed"
out=$(mktemp); render > "$out"
assert_eq "$(count_kind Deployment < "$out")" 1 "docs Deployment (public off)"
assert_eq "$(count_kind CronJob < "$out")" 1 "docs-build CronJob"
assert_eq "$(count_kind Job < "$out")" 2 "build and verify hooks"
assert_eq "$(count_kind ExternalSecret < "$out")" 2 "cookie secret, oidc hand-off"
assert_eq "$(count_kind SecretStore < "$out")" 1 "hub hand-off store"
assert_eq "$(count_kind HTTPRoute < "$out")" 1 "route"
assert_eq "$(count_kind Service < "$out")" 2 "docs (gate) and docs-nginx"
assert_eq "$(count_kind NetworkPolicy < "$out")" 4 "docs ingress/egress, build egress, hooks egress"
assert_eq "$(count_kind PersistentVolumeClaim < "$out")" 0 "no PVC"
assert_grep '"docs.alpha.spokes.example.com"' "$out" "default hostname prefix.tenant"
assert_grep 'oidc_issuer_url = "https://auth.example.com/realms/client-alpha"' "$out" "issuer derived from platform.keycloak.url and slug"
assert_grep 'redirect_url = "https://docs.alpha.spokes.example.com/oauth2/callback"' "$out" "oauth2-proxy redirect"
assert_grep 'key: tenant--alpha--DOCS_OAUTH2_COOKIE_SECRET' "$out" "cookie secret remoteRef"
assert_grep 'key: tenant--alpha--keycloak-client-docs' "$out" "hand-off Secret name"
assert_grep 'value: "example-alpha-docs"' "$out" "docs bucket"
assert_grep 'value: "https://docs.alpha.spokes.example.com"' "$out" "SITE_URL for the build"
assert_not_grep 'tenant--[a-z]+--[A-Z_]+: ' "$out" "no secret-looking literal"
python3 - "$out" <<'PY0' || fail "build hook must be a Sync hook in wave -1; verify PostSync"
import sys, yaml
jobs = {d["metadata"]["labels"]["axle.dev/hook"]: d["metadata"]["annotations"] for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Job"}
assert jobs["build"]["argocd.argoproj.io/hook"] == "Sync" and jobs["build"]["argocd.argoproj.io/sync-wave"] == "-1", jobs["build"]
assert jobs["verify"]["argocd.argoproj.io/hook"] == "PostSync"
PY0
# Admission contracts: digest images, limits, no SA token, non-root, read-only everywhere.
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
pods = []
for d in docs:
    if d["kind"] in ("Deployment", "Job"):
        pods.append((d["kind"] + "/" + d["metadata"]["name"], d["spec"]["template"]["spec"]))
    if d["kind"] == "CronJob":
        pods.append(("CronJob/" + d["metadata"]["name"], d["spec"]["jobTemplate"]["spec"]["template"]["spec"]))
assert len(pods) == 4, [p[0] for p in pods]
for name, p in pods:
    assert p.get("automountServiceAccountToken") is False, name
    assert p["serviceAccountName"] == "module-docs", name
    assert not any("projected" in v for v in p.get("volumes", [])), name
    for c in p["containers"] + p.get("initContainers", []):
        assert "@sha256:" in c["image"], (name, c["image"])
        assert {"cpu", "memory"} <= set(c["resources"]["limits"]), (name, c["name"])
        sc = c["securityContext"]
        assert sc["runAsNonRoot"] and not sc["allowPrivilegeEscalation"] and sc["capabilities"]["drop"] == ["ALL"], (name, c["name"])
        assert sc["readOnlyRootFilesystem"] is True, (name, c["name"])
dep = [d for d in docs if d["kind"] == "Deployment"][0]
names = [c["name"] for c in dep["spec"]["template"]["spec"]["containers"]]
assert names == ["nginx", "refresh", "oauth2-proxy"], names
assert [c["name"] for c in dep["spec"]["template"]["spec"]["initContainers"]] == ["sync-init"]
svc = {d["metadata"]["name"]: d for d in docs if d["kind"] == "Service"}
assert svc["docs"]["spec"]["ports"][0]["port"] == 4180 and svc["docs-nginx"]["spec"]["ports"][0]["port"] == 8080
route = [d for d in docs if d["kind"] == "HTTPRoute"][0]
assert route["spec"]["rules"][0]["backendRefs"][0]["port"] == 4180
ing = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "module-docs-ingress"][0]
assert ing["spec"]["ingress"][0]["ports"][0]["port"] == 4180
print("admission contracts ok")
PY
# DNS egress: kube-dns plus configured NodeLocal resolver, UDP and TCP 53,
# on both serving and docs-build selectors.
render --set 'network.dnsResolverIps[0]=169.254.20.10' > "$out"
python3 - "$out" <<'PYDNS' || fail "DNS egress missing from serving or build policy"
import sys, yaml
items = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d.get("kind") == "NetworkPolicy"]
by_name = {d["metadata"]["name"]: d for d in items}
for name in ("module-docs-egress", "module-docs-build-egress"):
    policy = by_name[name]
    rules = policy["spec"]["egress"]
    dns = next(r for r in rules if {p["protocol"] for p in r.get("ports", []) if p.get("port") == 53} == {"UDP", "TCP"})
    peers = dns["to"]
    assert any(p.get("ipBlock", {}).get("cidr") == "169.254.20.10/32" for p in peers), name
    assert any(p.get("namespaceSelector", {}).get("matchLabels", {}).get("kubernetes.io/metadata.name") == "kube-system" and p.get("podSelector", {}).get("matchLabels", {}).get("k8s-app") == "kube-dns" for p in peers), name
print("dns egress contracts ok")
PYDNS
# Public variant.
render --set public.enabled=true > "$out"
assert_eq "$(count_kind Deployment < "$out")" 2 "docs + docs-public"
assert_eq "$(count_kind HTTPRoute < "$out")" 2 "two routes"
assert_eq "$(count_kind CronJob < "$out")" 2 "two build CronJobs"
assert_eq "$(count_kind Job < "$out")" 3 "two build hooks + verify"
assert_grep '"docs-public.alpha.spokes.example.com"' "$out" "default public hostname"
assert_grep 'value: "site-public/"' "$out" "public target prefix"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
pub = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "docs-public"][0]
assert [c["name"] for c in pub["spec"]["template"]["spec"]["containers"]] == ["nginx", "refresh"], "public site has no gate"
assert pub["spec"]["template"]["spec"]["containers"][0]["volumeMounts"][0]["subPath"] == "public.conf"
PY
# Disabled: replicas 0, no hooks, no route, secrets kept, CronJob suspended.
render --set module.enabled=false > "$out"
assert_grep 'replicas: 0' "$out" "disabled scales to zero"
assert_grep 'suspend: true' "$out" "build suspended"
assert_eq "$(count_kind Job < "$out")" 0 "no hooks while disabled"
assert_eq "$(count_kind HTTPRoute < "$out")" 0 "no route while disabled"
assert_eq "$(count_kind ExternalSecret < "$out")" 2 "secrets kept"
# Uninstall guard.
! render --set module.state=uninstall >/dev/null 2>&1 || fail "uninstall without retainDataUntil must fail"
render --set module.state=uninstall --set module.retainDataUntil=2027-01-31 > "$out"
assert_eq "$(count_kind Deployment < "$out")" 0 "no workload after uninstall"
assert_grep 'retainDataUntil: "2027-01-31"' "$out" "retention marker"
# Existing-KSA stopgap, drill switch, regulated profile, required values.
render --set serviceAccount.create=false --set serviceAccount.name=pulse > "$out"
assert_eq "$(count_kind ServiceAccount < "$out")" 0 "no KSA rendered with create=false"
assert_grep 'serviceAccountName: pulse' "$out" "existing KSA used"
render --set verify.forceFail=true > "$out"; grep -A1 'name: VERIFY_FORCE_FAIL' "$out" | grep -q 'value: "true"' || fail "forceFail not propagated"
render --set tenant.profile=regulated > "$out"; assert_grep 'runtimeClassName: gvisor' "$out" "gvisor"
! render --set docs.bucket= >/dev/null 2>&1 || fail "docs.bucket must be required"
! render --set tenant.hostname= >/dev/null 2>&1 || fail "hostname must be required (oauth2-proxy redirect)"
# Nested add_header replaces inherited headers: every location must send the same
# security headers as the server block, including static-asset locations that set Cache-Control.
render --set public.enabled=true > "$out"
python3 - "$out" <<'PYHDR' || fail "nginx locations must send the full security header set"
import re, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = [d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "module-docs-nginx"][0]["data"]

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

private_required = [
    "add_header X-Content-Type-Options nosniff always;",
    "add_header Referrer-Policy strict-origin-when-cross-origin always;",
    "add_header X-Frame-Options SAMEORIGIN always;",
]
public_required = [
    "add_header X-Content-Type-Options nosniff always;",
    "add_header Referrer-Policy strict-origin-when-cross-origin always;",
    "add_header X-Frame-Options DENY always;",
    'add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;',
    'add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;',
    'add_header Content-Security-Policy "default-src \'self\';',
]
asset_spec = r"~* \.(js|css|png|jpg|jpeg|gif|ico|svg|woff|woff2|webp)$"
for name, conf, required in (("private.conf", cm["private.conf"], private_required), ("public.conf", cm["public.conf"], public_required)):
    assets = [body for spec, body in locations(conf) if spec == asset_spec]
    assert assets, (name, "missing static-asset location")
    assert_headers(f"{name} static assets", assets[0], required)
    for spec, body in locations(conf):
        assert_headers(f"{name} location {spec}", body, required)
print("nginx location headers ok")
PYHDR
python3 - "$out" <<'PYLIM' || fail "builder must pass source download cap defaults"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
jobs = [d for d in docs if d["kind"] == "Job" and str(d["metadata"]["labels"].get("axle.dev/hook", "")).startswith("build")]
assert jobs, "missing build hook"
for job in jobs:
    env = {e["name"]: e.get("value") for e in job["spec"]["template"]["spec"]["containers"][0]["env"]}
    assert env["DOCS_SOURCE_MAX_OBJECTS"] == "5000", env
    assert env["DOCS_SOURCE_MAX_OBJECT_BYTES"] == "33554432", env
    assert env["DOCS_SOURCE_MAX_TOTAL_BYTES"] == "536870912", env
print("builder source cap defaults ok")
PYLIM
pass
