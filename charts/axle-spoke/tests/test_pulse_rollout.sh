#!/usr/bin/env bash
# HP18: a Pulse redeploy must not drop traffic. One replica behind the GKE Gateway gave ~2 min of 503 while the NEG
# registered the new pod late and dropped the old one. The Deployment surges one pod, holds the old one for
# minReadySeconds after the new one is Ready, and the old pod sleeps in preStop (still serving) before SIGTERM, inside
# a grace period that is longer than the sleep. Same defaults on spokes and the hub.
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
trap 'rm -f "$out"' EXIT

check() {
  python3 - "$out" "$@" <<'PY'
import sys, yaml
path, pre, grace, ready = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
docs = [d for d in yaml.safe_load_all(open(path)) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "pulse")
spec = dep["spec"]
pod = spec["template"]["spec"]
c = next(x for x in pod["containers"] if x["name"] == "pulse")
assert spec["minReadySeconds"] == ready, spec.get("minReadySeconds")
assert spec["strategy"] == {"type": "RollingUpdate", "rollingUpdate": {"maxSurge": 1, "maxUnavailable": 0}}, spec.get("strategy")
assert pod["terminationGracePeriodSeconds"] == grace, pod.get("terminationGracePeriodSeconds")
assert pod["terminationGracePeriodSeconds"] > pre
if pre:
    assert c["lifecycle"] == {"preStop": {"exec": {"command": ["sleep", str(pre)]}}}, c.get("lifecycle")
else:
    assert "lifecycle" not in c, c.get("lifecycle")
# The gateway pod's own hooks are untouched by the Pulse values.
gw = next((d for d in docs if d["kind"] in ("StatefulSet", "Deployment") and d["metadata"]["name"] != "pulse"), None)
if gw:
    for x in gw["spec"]["template"]["spec"]["containers"]:
        cmd = x.get("lifecycle", {}).get("preStop", {}).get("exec", {}).get("command", [])
        assert cmd != ["sleep", str(pre)] or not pre, x["name"]
PY
}

# Spoke defaults: 30 s preStop sleep, 45 s grace, 20 s minReadySeconds.
render --set tenant.slug=sample --set pulse.enabled=true > "$out"
check 30 45 20 || fail "spoke defaults"

# Hub profile: the same defaults.
render --set tenant.slug=hub --set hub.enabled=true --set pulse.enabled=true --set pulse.profile=hub \
  --set pulse.hostname=pulse.example.test > "$out"
check 30 45 20 || fail "hub defaults"

# Configurable; preStopSeconds 0 drops the hook, minReadySeconds 0 is kept.
render --set tenant.slug=sample --set pulse.enabled=true --set pulse.lifecycle.preStopSeconds=10 \
  --set pulse.lifecycle.terminationGracePeriodSeconds=20 --set pulse.lifecycle.minReadySeconds=5 > "$out"
check 10 20 5 || fail "custom values"
render --set tenant.slug=sample --set pulse.enabled=true --set pulse.lifecycle.preStopSeconds=0 \
  --set pulse.lifecycle.minReadySeconds=0 > "$out"
check 0 45 0 || fail "preStop disabled"

# The grace period must outlast the preStop sleep, and the schema bounds the values.
! render --set tenant.slug=sample --set pulse.enabled=true --set pulse.lifecycle.preStopSeconds=60 >/dev/null 2>&1 \
  || fail "preStop >= grace accepted"
! render --set tenant.slug=sample --set pulse.enabled=true --set pulse.lifecycle.terminationGracePeriodSeconds=601 >/dev/null 2>&1 \
  || fail "grace > 600 accepted"
! render --set tenant.slug=sample --set pulse.enabled=true --set pulse.lifecycle.preStopSeconds=-1 >/dev/null 2>&1 \
  || fail "negative preStop accepted"
! render --set tenant.slug=sample --set pulse.enabled=true --set pulse.lifecycle.unknown=1 >/dev/null 2>&1 \
  || fail "unknown lifecycle key accepted"

# Pulse disabled: nothing rendered.
render --set tenant.slug=sample > "$out"
assert_not_grep 'name: pulse$' "$out" "pulse disabled"

# The runtime image ships `sleep` (coreutils in the Debian slim base); the hook depends on it.
grep -qE '^ARG NODE_IMAGE=node:[0-9]+-bookworm-slim(@sha256:[0-9a-f]{64})?$' "${REPO_DIR}/services/pulse/Dockerfile" \
  || fail "Pulse runtime image is no longer node:*-bookworm-slim: check that it still has /bin/sleep for the preStop hook"

pass
