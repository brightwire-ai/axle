#!/usr/bin/env bash
# Software factory phases 1-4, 6, 7: values.yaml defaults all 7 softwareFactory
# keys to false, the schema accepts only those 7 booleans (unknown keys fail),
# the Control API Deployment renders SF_ENABLED, SF_EVIDENCE_LOG, SF_EVAL_GATE,
# SF_PLAYBOOKS, SF_SIGNALS, SF_READY_QUEUE, and SF_REMEDIATION as "false" by
# default and "true" when enabled, and runners.heartbeatLeaseSeconds renders
# RUNNER_HEARTBEAT_LEASE_SECONDS when set (>= 60).
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
cleanup() { rm -f "$out"; }
trap cleanup EXIT

CA_IMG=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
RUNNER_IMG=registry.example.com/axle/runner@sha256:2222222222222222222222222222222222222222222222222222222222222222
base=(
  --set controlApi.enabled=true
  --set controlApi.image="$CA_IMG"
  --set controlApi.db.host=10.0.0.5
)
runners_base=(
  "${base[@]}"
  --set runners.enabled=true
  --set runners.image="$RUNNER_IMG"
  --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com
)

SF_VARS=(
  SF_ENABLED
  SF_EVIDENCE_LOG
  SF_EVAL_GATE
  SF_PLAYBOOKS
  SF_SIGNALS
  SF_READY_QUEUE
  SF_REMEDIATION
)

SF_KEYS=(
  enabled
  evidenceLog
  evalGate
  playbooks
  signals
  readyQueue
  remediation
)

# Default render: all 7 SF flags render as "false".
render "${base[@]}" > "$out"
for var in "${SF_VARS[@]}"; do
  grep -A1 "name: ${var}\$" "$out" | grep -q 'value: "false"' || fail "${var} defaults to false"
done
python3 - "$out" <<'PY' || fail "default softwareFactory env check"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"] if "name" in e}
for name in (
    "SF_ENABLED",
    "SF_EVIDENCE_LOG",
    "SF_EVAL_GATE",
    "SF_PLAYBOOKS",
    "SF_SIGNALS",
    "SF_READY_QUEUE",
    "SF_REMEDIATION",
):
    assert env[name] == "false", (name, env.get(name))
PY

# All 7 enabled: all 7 SF flags render as "true".
render "${base[@]}" \
  --set softwareFactory.enabled=true \
  --set softwareFactory.evidenceLog=true \
  --set softwareFactory.evalGate=true \
  --set softwareFactory.playbooks=true \
  --set softwareFactory.signals=true \
  --set softwareFactory.readyQueue=true \
  --set softwareFactory.remediation=true \
  > "$out"
for var in "${SF_VARS[@]}"; do
  grep -A1 "name: ${var}\$" "$out" | grep -q 'value: "true"' || fail "${var} renders true when enabled"
done
python3 - "$out" <<'PY' || fail "enabled softwareFactory env check"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"] if "name" in e}
for name in (
    "SF_ENABLED",
    "SF_EVIDENCE_LOG",
    "SF_EVAL_GATE",
    "SF_PLAYBOOKS",
    "SF_SIGNALS",
    "SF_READY_QUEUE",
    "SF_REMEDIATION",
):
    assert env[name] == "true", (name, env.get(name))
PY

# Independent toggles: enabling one keeps all other SF flags "false".
render "${base[@]}" --set softwareFactory.enabled=true > "$out"
grep -A1 'name: SF_ENABLED$' "$out" | grep -q 'value: "true"' || fail "SF_ENABLED renders true when set alone"
for var in SF_EVIDENCE_LOG SF_EVAL_GATE SF_PLAYBOOKS SF_SIGNALS SF_READY_QUEUE SF_REMEDIATION; do
  grep -A1 "name: ${var}\$" "$out" | grep -q 'value: "false"' || fail "${var} stays false when only enabled is set"
done

render "${base[@]}" --set softwareFactory.remediation=true > "$out"
grep -A1 'name: SF_REMEDIATION$' "$out" | grep -q 'value: "true"' || fail "SF_REMEDIATION renders true when set alone"
for var in SF_ENABLED SF_EVIDENCE_LOG SF_EVAL_GATE SF_PLAYBOOKS SF_SIGNALS SF_READY_QUEUE; do
  grep -A1 "name: ${var}\$" "$out" | grep -q 'value: "false"' || fail "${var} stays false when only remediation is set"
done

# RUNNER_HEARTBEAT_LEASE_SECONDS: absent when null/unset, rendered when set (>= 60), rejected below 60.
render "${runners_base[@]}" > "$out"
assert_not_grep 'RUNNER_HEARTBEAT_LEASE_SECONDS' "$out" "RUNNER_HEARTBEAT_LEASE_SECONDS is absent when unset"
render "${runners_base[@]}" --set runners.heartbeatLeaseSeconds=180 > "$out"
grep -A1 'name: RUNNER_HEARTBEAT_LEASE_SECONDS$' "$out" | grep -q 'value: "180"' || fail "runners.heartbeatLeaseSeconds=180 renders 180"
if render "${runners_base[@]}" --set runners.heartbeatLeaseSeconds=59 >/dev/null 2>&1; then
  fail "schema accepted runners.heartbeatLeaseSeconds below 60"
fi

# Schema validation: unknown keys and non-boolean values must fail.
if render "${base[@]}" --set softwareFactory.bogus=true >/dev/null 2>&1; then
  fail "schema accepted an unknown softwareFactory key"
fi
for key in "${SF_KEYS[@]}"; do
  if render "${base[@]}" --set-string "softwareFactory.${key}=true" >/dev/null 2>&1; then
    fail "schema accepted a non-boolean softwareFactory.${key} value"
  fi
done

pass
