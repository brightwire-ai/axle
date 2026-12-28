#!/usr/bin/env bash
# gateway.healthCheckPolicy: with tenant.hostname the chart renders exactly one HealthCheckPolicy for the
# gateway Service, probing /health on gateway.port (200 whatever the forwarded headers say). The GCLB
# prober comes from the gateway.trustedProxies ranges and sends no forwarded headers, so its default
# GET / is answered 403 proxy_attribution_required and the backend goes UNHEALTHY (canary 2026-09-22):
# the trustedProxies default is only safe with this policy. Absent without tenant.hostname (no HTTPRoute,
# nothing on the edge) and with enabled=false; still exactly one with the Teams webhook port on (GKE
# allows one policy per Service).
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)

gateway_hcps() {
  python3 - "$1" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
hcps = [d for d in docs if d["kind"] == "HealthCheckPolicy" and d["spec"]["targetRef"].get("name") == "gateway"]
print(len(hcps))
PY
}

render --set tenant.hostname=example.test > "$out"
assert_eq "$(gateway_hcps "$out")" 1 "one HealthCheckPolicy targets the gateway Service by default"
python3 - "$out" <<'PY' || fail "default policy shape"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
hcp = next(d for d in docs if d["kind"] == "HealthCheckPolicy" and d["metadata"]["name"] == "gateway")
assert hcp["apiVersion"] == "networking.gke.io/v1", hcp["apiVersion"]
assert hcp["metadata"]["namespace"] == "spoke-example", hcp["metadata"]
assert hcp["spec"]["targetRef"] == {"group": "", "kind": "Service", "name": "gateway"}, hcp["spec"]["targetRef"]
cfg = hcp["spec"]["default"]["config"]
assert cfg["type"] == "HTTP", cfg
assert cfg["httpHealthCheck"] == {"port": 3737, "requestPath": "/health"}, cfg
d = hcp["spec"]["default"]
assert d["checkIntervalSec"] == 15 and d["timeoutSec"] == 5 and d["healthyThreshold"] == 1 and d["unhealthyThreshold"] == 3, d
# the Service and the HTTPRoute backend the policy protects
svc = next(d for d in docs if d["kind"] == "Service" and d["metadata"]["name"] == "gateway")
assert 3737 in {p["port"] for p in svc["spec"]["ports"]}
route = next(d for d in docs if d["kind"] == "HTTPRoute" and d["metadata"]["name"] == "gateway")
assert route["spec"]["rules"][-1]["backendRefs"][0]["name"] == "gateway" and route["spec"]["rules"][-1]["backendRefs"][0]["port"] == 3737
# the default that makes the policy necessary is still there
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")
import json
assert json.loads(cm["data"]["openclaw.json"])["gateway"]["trustedProxies"] == ["130.211.0.0/22", "35.191.0.0/16"]
PY

# ordering: the policy is applied before the gateway Deployment (wave 0) so a sync that restarts the
# gateway with gateway.trustedProxies set never runs with the LB still probing GET / (2026-09-22 16:14)
python3 - "$out" <<'PY' || fail "policy wave precedes the Deployment wave"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
wave = lambda d: int(d["metadata"]["annotations"]["argocd.argoproj.io/sync-wave"])
hcp = next(d for d in docs if d["kind"] == "HealthCheckPolicy" and d["metadata"]["name"] == "gateway")
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")
assert wave(hcp) < wave(dep), (wave(hcp), wave(dep))
assert wave(hcp) <= wave(cm), (wave(hcp), wave(cm))
PY

# the health path is a value, never the readiness path (/startupz answers 403 to unattributable proxy traffic)
render --set tenant.hostname=example.test --set gateway.healthCheckPolicy.requestPath=/healthz > "$out"
assert_grep 'requestPath: "/healthz"' "$out" "requestPath override"
! render --set tenant.hostname=example.test --set gateway.healthCheckPolicy.requestPath=health >/dev/null 2>&1 || fail "schema must reject a path without a leading slash"

# gateway off the edge (no tenant.hostname => no HTTPRoute): no policy
render > "$out"
assert_eq "$(count_kind HTTPRoute < "$out")" 0 "no HTTPRoute without tenant.hostname"
assert_eq "$(gateway_hcps "$out")" 0 "no gateway HealthCheckPolicy without tenant.hostname"

# explicit off (non-GKE gateways)
render --set tenant.hostname=example.test --set gateway.healthCheckPolicy.enabled=false > "$out"
assert_eq "$(gateway_hcps "$out")" 0 "gateway.healthCheckPolicy.enabled=false renders none"
assert_grep 'kind: HTTPRoute' "$out" "HTTPRoute stays without the policy"

# Teams webhook port on: still one policy for the Service (it covers every port), no second one
render --set tenant.hostname=example.test --set gateway.channels.msteams.enabled=true > "$out"
assert_eq "$(gateway_hcps "$out")" 1 "one gateway HealthCheckPolicy with the msteams port on"
assert_eq "$(count_kind HealthCheckPolicy < "$out")" 1 "no other HealthCheckPolicy without Pulse"

# Pulse renders its own policy for its own Service; gateway keeps exactly one
render --set tenant.hostname=example.test --set pulse.enabled=true --set pulse.hostname=pulse.example.test > "$out"
assert_eq "$(count_kind HealthCheckPolicy < "$out")" 2 "gateway + pulse policies"
assert_eq "$(gateway_hcps "$out")" 1 "still one policy on the gateway Service"
pass
