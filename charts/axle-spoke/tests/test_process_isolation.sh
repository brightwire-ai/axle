#!/usr/bin/env bash
# Opt-in pod process isolation. Default sidecar.processIsolation=legacy keeps
# today's render. enforce turns the shared process namespace off when the
# active profile enables command execution, and refuses signal restarts in
# that combination so the operator switches to pod-delete.
source "$(dirname "$0")/lib.sh"
skip_without_helm

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

profile=$("${HELM}" show values "${CHART_DIR}" | python3 -c 'import sys,yaml; print(yaml.safe_load(sys.stdin).get("profile") or "standard")')
exec_on=(--set "profiles.${profile}.exec.enabled=true" --set "profiles.${profile}.exec.sandboxed=true")

notes() {
  "${HELM}" install test-release "${CHART_DIR}" --dry-run=client "$@" \
    | awk 'BEGIN{p=0} /^NOTES:/{p=1; next} p{print}'
}

share_ns() {
  python3 - "$1" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
print("true" if dep["spec"]["template"]["spec"].get("shareProcessNamespace") is True else "false")
PY
}

pods_delete() {
  python3 - "$1" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
role = next(d for d in docs if d["kind"] == "Role" and d["metadata"]["name"] == "sidecar")
pods = next(r for r in role["rules"] if r["resources"] == ["pods"])
print("true" if "delete" in pods["verbs"] else "false")
PY
}

# Default values keep processIsolation at legacy and render as they do today:
# shared process namespace on, no isolation warning, restart mode unchanged.
assert_eq "$("${HELM}" show values "${CHART_DIR}" | python3 -c 'import sys,yaml; print(yaml.safe_load(sys.stdin)["sidecar"]["processIsolation"])')" "legacy" "default processIsolation"
assert_eq "$("${HELM}" show values "${CHART_DIR}" | python3 -c 'import sys,yaml; print(yaml.safe_load(sys.stdin)["sidecar"]["shareProcessNamespace"])')" "True" "default shareProcessNamespace stays true"
assert_eq "$("${HELM}" show values "${CHART_DIR}" | python3 -c 'import sys,yaml; print(yaml.safe_load(sys.stdin)["sidecar"]["restart"]["mode"])')" "signal" "default restart mode stays signal"

render > "$tmp/default.yaml"
render --set sidecar.processIsolation=legacy > "$tmp/legacy.yaml"
cmp -s "$tmp/default.yaml" "$tmp/legacy.yaml" || fail "default render must match sidecar.processIsolation=legacy"
assert_eq "$(share_ns "$tmp/default.yaml")" "true" "default render keeps the shared process namespace"
assert_eq "$(pods_delete "$tmp/default.yaml")" "false" "default signal mode does not grant pods delete"
notes > "$tmp/default.notes"
notes --set sidecar.processIsolation=legacy > "$tmp/legacy.notes"
cmp -s "$tmp/default.notes" "$tmp/legacy.notes" || fail "default NOTES must match sidecar.processIsolation=legacy"
assert_not_grep 'processIsolation' "$tmp/default.notes" "default NOTES omit the isolation warning"
assert_not_grep 'process isolation' "$tmp/default.notes" "default NOTES omit the isolation warning text"

# Hub-mode default render stays on the shared namespace as today.
render --set tenant.slug=hub --set hub.enabled=true \
  --set tenant.gsaEmail=hub-gateway@example-project.iam.gserviceaccount.com \
  --set secrets.cluster.name=axle --set secrets.cluster.location=us-central1 \
  --set secrets.cluster.projectId=example-project \
  --set sidecar.identity.workloadPool=example-project.svc.id.goog > "$tmp/hub.yaml"
assert_eq "$(share_ns "$tmp/hub.yaml")" "true" "hub-mode default keeps the shared process namespace"

# Repro: command execution on with chart defaults still shares the namespace
# under legacy. enforce plus the default signal restart must fail closed.
render "${exec_on[@]}" > "$tmp/exec-legacy.yaml"
assert_eq "$(share_ns "$tmp/exec-legacy.yaml")" "true" "legacy with exec on still shares the process namespace"
if render "${exec_on[@]}" --set sidecar.processIsolation=enforce >"$tmp/enforce-signal.yaml" 2>"$tmp/enforce-signal.err"; then
  fail "enforce with exec on and restart.mode=signal must fail rendering"
fi
assert_grep 'pod-delete' "$tmp/enforce-signal.err" "enforce failure tells the operator to switch to pod-delete"
assert_grep 'processIsolation' "$tmp/enforce-signal.err" "enforce failure names sidecar.processIsolation"

# enforce with exec off keeps the shared namespace used by signal restarts.
render --set sidecar.processIsolation=enforce > "$tmp/enforce-exec-off.yaml"
assert_eq "$(share_ns "$tmp/enforce-exec-off.yaml")" "true" "enforce with exec off keeps the shared process namespace"
assert_eq "$(pods_delete "$tmp/enforce-exec-off.yaml")" "false" "enforce with exec off keeps signal-mode RBAC"

# enforce with exec on and pod-delete drops the shared namespace and grants pods delete.
render "${exec_on[@]}" --set sidecar.processIsolation=enforce --set sidecar.restart.mode=pod-delete > "$tmp/enforce-pod-delete.yaml"
assert_eq "$(share_ns "$tmp/enforce-pod-delete.yaml")" "false" "enforce with exec on renders no shared process namespace"
assert_eq "$(pods_delete "$tmp/enforce-pod-delete.yaml")" "true" "pod-delete mode grants the sidecar pods delete"
assert_grep 'value: "pod-delete"' "$tmp/enforce-pod-delete.yaml" "AXLE_RESTART_MODE is pod-delete"

# An unused profile with exec on does not change the active profile render.
render --set sidecar.processIsolation=enforce --set profiles.lite.exec.enabled=true --set profiles.lite.exec.sandboxed=true > "$tmp/enforce-unused.yaml"
assert_eq "$(share_ns "$tmp/enforce-unused.yaml")" "true" "enforce ignores exec on an unused profile"

# legacy with exec on still renders, and NOTES warn that isolation is not enforced.
notes "${exec_on[@]}" > "$tmp/legacy-exec.notes"
assert_grep 'processIsolation' "$tmp/legacy-exec.notes" "legacy with exec on warns in NOTES"
assert_grep 'enforce' "$tmp/legacy-exec.notes" "legacy warning names the enforce setting"
assert_eq "$(share_ns "$tmp/exec-legacy.yaml")" "true" "legacy with exec on still shares the process namespace"

# Schema rejects unknown processIsolation values on the chart and the fleet contract.
! render --set sidecar.processIsolation=strict >/dev/null 2>&1 || fail "schema accepted an unknown processIsolation value"
! render --set sidecar.processIsolation=true >/dev/null 2>&1 || fail "schema accepted a boolean processIsolation value"
python3 - "${CHART_DIR}/values.schema.json" "${REPO_DIR}/schemas/spoke-values.schema.json" <<'PY' || fail "processIsolation schema enum"
import json, sys
chart, fleet = (json.load(open(p)) for p in sys.argv[1:3])
for name, schema in (("chart", chart), ("fleet", fleet)):
    prop = schema["properties"]["sidecar"]["properties"]["processIsolation"]
    assert prop["type"] == "string", name
    assert prop["enum"] == ["legacy", "enforce"], (name, prop)
print("processIsolation schema enum ok")
PY
if python3 -c 'import jsonschema' 2>/dev/null; then
  python3 - "${CHART_DIR}/values.schema.json" "${REPO_DIR}/schemas/spoke-values.schema.json" <<'PY' || fail "schema rejects unknown processIsolation"
import json, sys, jsonschema
chart, fleet = (json.load(open(p)) for p in sys.argv[1:3])
chart_ok = {"sidecar": {"processIsolation": "legacy"}}
jsonschema.validate(chart_ok, chart)
jsonschema.validate({"sidecar": {"processIsolation": "enforce"}}, chart)
fleet_base = {
    "profile": "standard",
    "tenant": {"hostname": "example.spokes.example.com"},
    "pack": {
        "name": "spoke-base",
        "version": "1.2.3",
        "image": "registry.example.com/axle/packs/spoke-base@sha256:0000000000000000000000000000000000000000000000000000000000000000",
    },
}
jsonschema.validate({**fleet_base, "sidecar": {"processIsolation": "legacy"}}, fleet)
jsonschema.validate({**fleet_base, "sidecar": {"processIsolation": "enforce"}}, fleet)
for schema, sample in (
    (chart, {"sidecar": {"processIsolation": "strict"}}),
    (fleet, {**fleet_base, "sidecar": {"processIsolation": "strict"}}),
):
    try:
        jsonschema.validate(sample, schema)
    except jsonschema.ValidationError:
        continue
    raise SystemExit("schema accepted processIsolation=strict")
print("schema rejects unknown processIsolation")
PY
fi

pass
