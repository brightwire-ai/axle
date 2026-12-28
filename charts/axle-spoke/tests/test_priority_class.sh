#!/usr/bin/env bash
# Gateway PriorityClass wiring (#1707):
# - upgrade-safe default omits priorityClassName so chart upgrades never fail before axle-platform syncs;
# - setting gateway.priorityClassName sets spec.priorityClassName on hub and spoke gateway pods (never on Pulse);
# - reserved system-* names and malformed names fail both schema and template validation.
# shellcheck source=charts/axle-spoke/tests/lib.sh
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
trap 'rm -f "$out"' EXIT

# 1. Default spoke render omits priorityClassName cleanly (upgrade-safe).
render --set tenant.slug=alpha > "$out"
python3 - "$out" <<'PY' || fail "default spoke render should omit priorityClassName"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
ps = dep["spec"]["template"]["spec"]
assert "priorityClassName" not in ps, f"unexpected priorityClassName in default render: {ps.get('priorityClassName')!r}"
print("default spoke omits priorityClassName ok")
PY

# 2. Setting gateway.priorityClassName applies to spoke gateway and NOT to Pulse.
render --set tenant.slug=alpha \
  --set gateway.priorityClassName=axle-gateway \
  --set pulse.enabled=true \
  --set pulse.hostname=alpha-pulse.spokes.example.com > "$out"
python3 - "$out" <<'PY' || fail "spoke gateway priorityClassName contract"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
deps = {d["metadata"]["name"]: d for d in docs if d["kind"] == "Deployment"}
gw_ps = deps["gateway"]["spec"]["template"]["spec"]
assert gw_ps.get("priorityClassName") == "axle-gateway", gw_ps.get("priorityClassName")
pulse_ps = deps["pulse"]["spec"]["template"]["spec"]
assert "priorityClassName" not in pulse_ps, f"pulse must stay default priority so gateway can preempt it: {pulse_ps.get('priorityClassName')!r}"
print("spoke gateway priorityClassName set and pulse stays default ok")
PY

# 3. Hub mode gateway honors gateway.priorityClassName too, and omits when empty.
hub_common=(--set tenant.slug=hub --set hub.enabled=true --set tenant.gsaEmail=hub-gateway@example-project.iam.gserviceaccount.com
  --set secrets.cluster.name=axle --set secrets.cluster.location=us-central1 --set secrets.cluster.projectId=example-project
  --set sidecar.identity.workloadPool=example-project.svc.id.goog)

render "${hub_common[@]}" > "$out"
python3 - "$out" <<'PY' || fail "hub default render should omit priorityClassName"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
assert "priorityClassName" not in dep["spec"]["template"]["spec"]
print("hub default omits priorityClassName ok")
PY

render "${hub_common[@]}" --set gateway.priorityClassName=axle-gateway > "$out"
python3 - "$out" <<'PY' || fail "hub gateway priorityClassName override"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
assert dep["spec"]["template"]["spec"].get("priorityClassName") == "axle-gateway"
print("hub gateway priorityClassName ok")
PY

# 4. Fleet custom PriorityClass override and explicit empty string omission.
render --set tenant.slug=alpha --set gateway.priorityClassName=custom-gateway > "$out"
python3 - "$out" <<'PY' || fail "custom gateway.priorityClassName override"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
assert dep["spec"]["template"]["spec"].get("priorityClassName") == "custom-gateway"
print("custom gateway.priorityClassName ok")
PY

render --set tenant.slug=alpha --set gateway.priorityClassName="" > "$out"
python3 - "$out" <<'PY' || fail "empty gateway.priorityClassName omission"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
assert "priorityClassName" not in dep["spec"]["template"]["spec"]
print("empty gateway.priorityClassName omits field ok")
PY

# 5. Negative / fail-closed checks: reserved system-* and malformed names rejected by Helm.
! render --set tenant.slug=alpha --set gateway.priorityClassName=system-cluster-critical >/dev/null 2>&1 || fail "system-cluster-critical accepted"
! render --set tenant.slug=alpha --set gateway.priorityClassName=system-node-critical >/dev/null 2>&1 || fail "system-node-critical accepted"
! render --set tenant.slug=alpha --set gateway.priorityClassName=Invalid_Name >/dev/null 2>&1 || fail "invalid DNS name accepted"
! render --set tenant.slug=alpha --set gateway.priorityClassName=bad..dots >/dev/null 2>&1 || fail "consecutive dots accepted"
! render --set tenant.slug=alpha --set 'gateway.priorityClassName=has space' >/dev/null 2>&1 || fail "whitespace name accepted"

# 6. Both chart and fleet JSON schemas validate gateway.priorityClassName consistently.
if python3 -c 'import jsonschema, yaml' 2>/dev/null; then
  python3 - "${CHART_DIR}/values.schema.json" "${REPO_DIR}/schemas/spoke-values.schema.json" <<'PY' || fail "schema validation for gateway.priorityClassName"
import json, sys, yaml, jsonschema
chart, fleet = (json.load(open(p)) for p in sys.argv[1:3])
base = yaml.safe_load("""
profile: standard
tenant:
  hostname: canary.spokes.example.com
  gsaEmail: spoke-canary@example-project.iam.gserviceaccount.com
pack:
  name: spoke-base
  version: 1.2.3
  image: registry.example.com/axle/packs/spoke-base@sha256:0000000000000000000000000000000000000000000000000000000000000000
""")
for good in ("", "axle-gateway", "custom.priority-1"):
    s = json.loads(json.dumps(base))
    s["gateway"] = {"priorityClassName": good}
    jsonschema.validate(s, fleet)
    s["tenant"]["slug"] = "canary"
    jsonschema.validate(s, chart)
for bad in ("system-cluster-critical", "system-node-critical", "Bad_Name", "bad..dots", "has space", 123, None):
    s = json.loads(json.dumps(base))
    s["gateway"] = {"priorityClassName": bad}
    for name, schema in (("fleet", fleet), ("chart", chart)):
        try:
            jsonschema.validate(s, schema)
            raise SystemExit(f"{name} schema unexpectedly accepted gateway.priorityClassName={bad!r}")
        except jsonschema.ValidationError:
            pass
print("chart and fleet schemas validate gateway.priorityClassName ok")
PY
fi

pass
