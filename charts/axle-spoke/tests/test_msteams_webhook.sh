#!/usr/bin/env bash
# Teams channel webhook (channels.msteams.webhook): off by default (no extra port, Service port,
# HTTPRoute rule or ingress port); on, the plugin's webhook port is exposed on the gateway container
# and Service, the HTTPRoute routes exactly webhook.path on tenant.hostname to it, the edge ingress
# policy admits that port, the base config carries channels.msteams.webhook, and the Service-wide
# gateway HealthCheckPolicy (gateway.healthCheckPolicy, tests/test_health_check_policy.sh) stays the
# only one, so the LB probes the gateway health route for the webhook port too (the plugin answers
# 401 on its own port).
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); base=$(mktemp)
common=(--set tenant.hostname=example.test)

render "${common[@]}" > "$out"
assert_not_grep 'name: msteams' "$out" "no msteams port by default"
assert_not_grep 'type: Exact' "$out" "no exact-path HTTPRoute rule by default"
extract_base_config "$out" "$base"
python3 - "$base" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))
ms = c["channels"]["msteams"]
assert ms == {"enabled": False}, ms
PY

render "${common[@]}" --set gateway.channels.msteams.enabled=true > "$out"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
gw = next(c for c in dep["spec"]["template"]["spec"]["containers"] if c["name"] == "gateway")
ports = {p["name"]: p["containerPort"] for p in gw["ports"]}
assert ports.get("msteams") == 3978, ports
svc = next(d for d in docs if d["kind"] == "Service" and d["metadata"]["name"] == "gateway")
sp = {p["name"]: p for p in svc["spec"]["ports"]}
assert sp["msteams"]["port"] == 3978 and sp["msteams"]["targetPort"] == "msteams", sp
route = next(d for d in docs if d["kind"] == "HTTPRoute" and d["metadata"]["name"] == "gateway")
rules = route["spec"]["rules"]
assert len(rules) == 2, rules
m = rules[0]["matches"][0]
assert m["path"] == {"type": "Exact", "value": "/api/messages"} and "method" not in m, m  # GKE Gateway rejects method matches (GWCER104)
assert rules[0]["backendRefs"][0]["port"] == 3978 and rules[0]["backendRefs"][0]["name"] == "gateway"
assert rules[1]["matches"][0]["path"]["type"] == "PathPrefix"
np = next(d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "gateway-ingress-from-edge")
np_ports = {p["port"] for p in np["spec"]["ingress"][0]["ports"]}
assert 3978 in np_ports and 3737 in np_ports, np_ports
# the sidecar port stays closed to the edge
assert 9090 not in np_ports
# LB health check: the plugin answers 401 on its port, so every backend of the Service probes the
# gateway health route on the gateway port (2026-09-22 NoHealthyUpstream finding); exactly one policy
# for the Service (GKE allows one), the gateway.healthCheckPolicy one
hcps = [d for d in docs if d["kind"] == "HealthCheckPolicy" and d["spec"]["targetRef"]["name"] == "gateway"]
assert len(hcps) == 1, hcps
hc = hcps[0]["spec"]["default"]["config"]["httpHealthCheck"]
assert hc == {"port": 3737, "requestPath": "/health"}, hc
assert hcps[0]["spec"]["targetRef"] == {"group": "", "kind": "Service", "name": "gateway"}, hcps[0]["spec"]["targetRef"]
print("msteams webhook wiring ok")
PY
# the channel-specific policy key is gone (one policy per Service lives under gateway.healthCheckPolicy)
! render "${common[@]}" --set gateway.channels.msteams.enabled=true --set gateway.channels.msteams.healthCheckPolicy.enabled=false >/dev/null 2>&1 || fail "schema must reject channels.msteams.healthCheckPolicy"
render "${common[@]}" --set gateway.channels.msteams.enabled=true > "$out"
extract_base_config "$out" "$base"
python3 - "$base" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))
ms = c["channels"]["msteams"]
# OpenClaw 2026.10.35 rejects channels.msteams.webhook.port (additionalProperties: false),
# flipping core-only vs plugin-schema validity in config-guard (#2247). webhook carries path
# only; legacyWebhook keeps the dedicated 3978 listener active on 0.0.0.0.
assert ms["enabled"] is True, ms
assert ms["webhook"] == {"path": "/api/messages"}, ms
assert "port" not in ms["webhook"], ms
assert ms["legacyWebhook"] == {"port": 3978, "host": "0.0.0.0"}, ms
PY
# Custom webhook port propagates to legacyWebhook (never webhook.port)
render "${common[@]}" --set gateway.channels.msteams.enabled=true --set gateway.channels.msteams.webhook.port=4123 > "$out"
extract_base_config "$out" "$base"
python3 - "$base" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))
ms = c["channels"]["msteams"]
assert ms["webhook"] == {"path": "/api/messages"}, ms
assert ms["legacyWebhook"] == {"port": 4123, "host": "0.0.0.0"}, ms
PY
# Operator can disable the legacy listener via baseConfigOverrides.channels.msteams.legacyWebhook=false
render "${common[@]}" --set gateway.channels.msteams.enabled=true --set gateway.baseConfigOverrides.channels.msteams.legacyWebhook=false > "$out"
extract_base_config "$out" "$base"
python3 - "$base" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))
ms = c["channels"]["msteams"]
assert ms["webhook"] == {"path": "/api/messages"}, ms
assert ms["legacyWebhook"] is False, ms
PY
# Stale baseConfigOverrides.channels.msteams.webhook.port is stripped so plugin validation cannot flip
render "${common[@]}" --set gateway.channels.msteams.enabled=true --set gateway.baseConfigOverrides.channels.msteams.webhook.port=4567 > "$out"
extract_base_config "$out" "$base"
python3 - "$base" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))
ms = c["channels"]["msteams"]
assert ms["webhook"] == {"path": "/api/messages"}, ms
assert "port" not in ms["webhook"], ms
assert ms["legacyWebhook"] == {"port": 4567, "host": "0.0.0.0"}, ms
PY
pass
