#!/usr/bin/env bash
# Subscription model chains (Model sign-ins MS10, services/sidecar modelchain.js): the sidecar gets the
# auto-chain env from sidecar.modelAuthChain, default on, and the schema refuses bad values.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
common=(--set tenant.slug=alpha --set secrets.cluster.name=axle --set secrets.cluster.location=us-central1 --set secrets.cluster.projectId=example-project)

check_env() {
  python3 - "$out" "$@" <<'PY'
import sys, yaml
want = dict(a.split("=", 1) for a in sys.argv[2:])
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
spec = dep["spec"]["template"]["spec"]
cs = {c["name"]: c for c in spec["containers"] + spec.get("initContainers", [])}
sc = {e["name"]: e.get("value") for e in cs["sidecar"]["env"]}
gw = {e["name"] for e in cs["gateway"]["env"]}
for k, v in want.items():
    assert sc.get(k) == v, f"{k}: expected {v!r}, got {sc.get(k)!r}"
    assert k not in gw, f"{k} must be sidecar-only"
print("model-auth chain env ok:", ", ".join(f"{k}={v}" for k, v in want.items()))
PY
}

absent_env() {
  python3 - "$out" "$@" <<'PY'
import sys, yaml
names = sys.argv[2:]
dep = next(d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
spec = dep["spec"]["template"]["spec"]
cs = {c["name"]: c for c in spec["containers"] + spec.get("initContainers", [])}
sc = {e["name"]: e.get("value") for e in cs["sidecar"]["env"]}
gw = {e["name"] for e in cs["gateway"]["env"]}
for k in names:
    assert k not in sc, f"{k} must be omitted when unset, got {sc.get(k)!r}"
    assert k not in gw, f"{k} must be sidecar-only"
print("model-auth chain env omitted:", ", ".join(names))
PY
}

render "${common[@]}" > "$out"
check_env AXLE_MODEL_AUTH_AUTO_CHAIN=true AXLE_SUBSCRIPTION_MODEL_XAI=xai/grok-4.7 AXLE_SUBSCRIPTION_MODEL_OPENAI=openai/gpt-5.6-sol AXLE_MODEL_AUTH_XAI_TOOL_CAP=350 AXLE_MODEL_AUTH_XAI_WHEN_TOOLS_UNKNOWN=include AXLE_CODING_MODEL=litellm/default AXLE_CODING_AGENTS=engineering AXLE_MODEL_AUTH_PROBE_ENABLED=false AXLE_MODEL_AUTH_PROBE_TIMEOUT_SECONDS=120 AXLE_MODEL_AUTH_PROBE_MIN_INTERVAL_SECONDS=3600 AXLE_MODEL_AUTH_PROBE_VALIDITY_HOURS=12
# keepAsWritten defaults empty and is not passed. A non-empty list reaches the sidecar only.
absent_env AXLE_MODEL_AUTH_CHAIN_KEEP_AS_WRITTEN

render "${common[@]}" --set 'sidecar.modelAuthChain.keepAsWritten[0]=reviewer' \
  --set 'sidecar.modelAuthChain.keepAsWritten[1]=builder' > "$out"
check_env AXLE_MODEL_AUTH_CHAIN_KEEP_AS_WRITTEN=reviewer,builder

render "${common[@]}" --set sidecar.modelAuthChain.enabled=false --set sidecar.modelAuthChain.xaiModel=xai/grok-4.8 \
  --set sidecar.modelAuthChain.xaiToolCap=0 --set sidecar.modelAuthChain.xaiWhenToolCountUnknown=exclude > "$out"
check_env AXLE_MODEL_AUTH_AUTO_CHAIN=false AXLE_SUBSCRIPTION_MODEL_XAI=xai/grok-4.8 AXLE_MODEL_AUTH_XAI_TOOL_CAP=0 AXLE_MODEL_AUTH_XAI_WHEN_TOOLS_UNKNOWN=exclude

# Subscription egress probe (services/sidecar egressprobe.js): the sidecar probes the tenant egress
# proxy only, because that is the proxy the tenant's own allowlist governs. Without it there is no probe.
render "${common[@]}" > "$out"
if grep -q 'name: AXLE_EGRESS_PROXY_URL' "$out"; then echo "FAIL: AXLE_EGRESS_PROXY_URL rendered without the tenant egress proxy" >&2; exit 1; fi
render "${common[@]}" --set egress.proxy.enabled=true --set 'egress.allowlist[0].class=openai-subscription' \
  --set 'egress.allowlist[0].hosts[0]=.openai.com' > "$out"
check_env AXLE_EGRESS_PROXY_URL=http://egress-proxy.spoke-alpha.svc.cluster.local:3128

# Subscription model probe (probe plan OP01, modelprobe.js): defaults off (dark), an
# explicit enable renders, schema refuses bad values, and the probe env never
# reaches the gateway container.
render "${common[@]}" --set sidecar.modelAuthProbe.enabled=true --set sidecar.modelAuthProbe.timeoutSeconds=60 \
  --set sidecar.modelAuthProbe.minIntervalSeconds=7200 --set sidecar.modelAuthProbe.validityHours=24 > "$out"
check_env AXLE_MODEL_AUTH_PROBE_ENABLED=true AXLE_MODEL_AUTH_PROBE_TIMEOUT_SECONDS=60 AXLE_MODEL_AUTH_PROBE_MIN_INTERVAL_SECONDS=7200 AXLE_MODEL_AUTH_PROBE_VALIDITY_HOURS=24

for bad in sidecar.modelAuthChain.xaiModel=litellm/default sidecar.modelAuthChain.openaiModel=xai/grok-4.7 \
  sidecar.modelAuthChain.xaiWhenToolCountUnknown=maybe sidecar.modelAuthChain.xaiToolCap=-1 sidecar.modelAuthChain.extra=1 \
  'sidecar.modelAuthChain.keepAsWritten[0]=Reviewer' 'sidecar.modelAuthChain.keepAsWritten[0]=reviewer_seat' \
  sidecar.modelAuthProbe.enabled=maybe sidecar.modelAuthProbe.timeoutSeconds=5 sidecar.modelAuthProbe.timeoutSeconds=601 \
  sidecar.modelAuthProbe.minIntervalSeconds=30 sidecar.modelAuthProbe.validityHours=0 sidecar.modelAuthProbe.validityHours=169 \
  sidecar.modelAuthProbe.extra=1; do
  if render "${common[@]}" --set "$bad" > /dev/null 2>&1; then fail "schema accepted $bad"; fi
done
rm -f "$out"
pass
