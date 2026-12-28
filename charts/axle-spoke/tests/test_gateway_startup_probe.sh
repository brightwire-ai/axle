#!/usr/bin/env bash
# Gateway startupProbe window is configurable via gateway.probes.startupPeriodSeconds
# and gateway.probes.startupFailureThreshold (issue #2093), keeping the 5s x 60 (300s)
# default and rejecting non-positive or non-integer values via values.schema.json.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# (a) Default render preserves periodSeconds: 5 and failureThreshold: 60 (300s).
render >"$tmp/default.yaml"
python3 - "$tmp/default.yaml" <<'PY'
import sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
gw = next(c for c in dep["spec"]["template"]["spec"]["containers"] if c["name"] == "gateway")
probe = gw["startupProbe"]
assert probe["httpGet"]["path"] == "/startupz", probe
assert probe["periodSeconds"] == 5, f"expected default periodSeconds 5, got {probe.get('periodSeconds')}"
assert probe["failureThreshold"] == 60, f"expected default failureThreshold 60, got {probe.get('failureThreshold')}"
PY

# (b) Overriding both keys renders the requested startup probe window.
render \
  --set gateway.probes.startupPeriodSeconds=10 \
  --set gateway.probes.startupFailureThreshold=90 >"$tmp/override.yaml"
python3 - "$tmp/override.yaml" <<'PY'
import sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
gw = next(c for c in dep["spec"]["template"]["spec"]["containers"] if c["name"] == "gateway")
probe = gw["startupProbe"]
assert probe["periodSeconds"] == 10, f"expected overridden periodSeconds 10, got {probe.get('periodSeconds')}"
assert probe["failureThreshold"] == 90, f"expected overridden failureThreshold 90, got {probe.get('failureThreshold')}"
PY

# Single-key override in hub mode keeps the other default intact (e.g. 15m window: 5s x 180).
render --set tenant.slug=hub --set hub.enabled=true --set gateway.probes.startupFailureThreshold=180 >"$tmp/single.yaml"
python3 - "$tmp/single.yaml" <<'PY'
import sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
gw = next(c for c in dep["spec"]["template"]["spec"]["containers"] if c["name"] == "gateway")
probe = gw["startupProbe"]
assert probe["periodSeconds"] == 5, f"expected default periodSeconds 5, got {probe.get('periodSeconds')}"
assert probe["failureThreshold"] == 180, f"expected overridden failureThreshold 180, got {probe.get('failureThreshold')}"
PY

# Clearing a key with null falls back to the chart default (never renders 0).
render --set gateway.probes.startupPeriodSeconds=null --set gateway.probes.startupFailureThreshold=null >"$tmp/nulls.yaml"
python3 - "$tmp/nulls.yaml" <<'PY'
import sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
gw = next(c for c in dep["spec"]["template"]["spec"]["containers"] if c["name"] == "gateway")
probe = gw["startupProbe"]
assert probe["periodSeconds"] == 5, f"expected default periodSeconds 5 on null, got {probe.get('periodSeconds')}"
assert probe["failureThreshold"] == 60, f"expected default failureThreshold 60 on null, got {probe.get('failureThreshold')}"
PY

# (c) Invalid values (0, negative, float, string) fail schema validation.
for arg in \
  "gateway.probes.startupPeriodSeconds=0" \
  "gateway.probes.startupPeriodSeconds=-1" \
  "gateway.probes.startupFailureThreshold=0" \
  "gateway.probes.startupFailureThreshold=-5" \
  "gateway.probes.startupPeriodSeconds=1.5" \
  "gateway.probes.startupFailureThreshold=five"; do
  if render --set "$arg" >/dev/null 2>&1; then
    fail "schema validation accepted invalid value: $arg"
  fi
done

# Template guard also fails closed when schema validation is bypassed.
for arg in \
  "gateway.probes.startupPeriodSeconds=0" \
  "gateway.probes.startupFailureThreshold=0"; do
  if render --skip-schema-validation --set "$arg" >/dev/null 2>&1; then
    fail "template guard accepted invalid value with --skip-schema-validation: $arg"
  fi
done

pass
