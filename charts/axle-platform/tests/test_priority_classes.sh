#!/usr/bin/env bash
# Cluster-scoped scheduling PriorityClasses for agent gateways (#1707):
# renders axle-gateway by default below Kubernetes system-cluster-critical,
# supports fleet toggles/overrides, and rejects unsafe or malformed definitions.
# shellcheck source=charts/axle-platform/tests/lib.sh
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
vals=$(mktemp)
trap 'rm -f "$out" "$vals"' EXIT

# 1. Default render produces PriorityClass/axle-gateway with safe bounds.
# shellcheck disable=SC2119  # render chart defaults
render > "$out"
assert_eq "$(count_kind PriorityClass < "$out")" 1 "default PriorityClass count"

python3 - "$out" <<'PY' || fail "default PriorityClass contract"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d.get("kind") == "PriorityClass"]
assert len(docs) == 1, f"expected 1 PriorityClass, got {len(docs)}"
pc = docs[0]
assert pc["apiVersion"] == "scheduling.k8s.io/v1", pc["apiVersion"]
assert pc["metadata"]["name"] == "axle-gateway", pc["metadata"]["name"]
assert pc["metadata"]["labels"]["axle.dev/layer"] == "core", pc["metadata"]["labels"]
assert pc["metadata"]["annotations"]["argocd.argoproj.io/sync-wave"] == "-10", pc["metadata"]["annotations"]
val = pc["value"]
assert isinstance(val, int) and not isinstance(val, bool), f"value must be int, got {val!r}"
assert val == 100000, f"expected default value 100000, got {val}"
assert 0 < val <= 1000000000, f"value out of safe user PriorityClass bounds: {val}"
assert val < 2000000000, f"value must stay below system-cluster-critical (2000000000): {val}"
assert val < 2000001000, f"value must stay below system-node-critical (2000001000): {val}"
assert pc["globalDefault"] is False, pc["globalDefault"]
assert pc["preemptionPolicy"] == "PreemptLowerPriority", pc["preemptionPolicy"]
assert isinstance(pc.get("description"), str) and pc["description"].strip(), "description required"
print("default PriorityClass ok")
PY

# 2. namePrefix override flows into PriorityClass metadata.name.
render --set namePrefix=custom > "$out"
assert_eq "$(count_kind PriorityClass < "$out")" 1 "custom prefix PriorityClass count"
assert_grep '^  name: custom-gateway$' "$out" "custom prefix PriorityClass name"

# 3. priorityClasses.enabled=false removes all PriorityClasses.
render --set priorityClasses.enabled=false > "$out"
assert_eq "$(count_kind PriorityClass < "$out")" 0 "disabled PriorityClasses omitted"

# 4. Fleet override can define multiple classes including preemptionPolicy: Never.
cat > "$vals" <<'YAML'
priorityClasses:
  enabled: true
  classes:
    - name: gateway
      value: 200000
      globalDefault: false
      preemptionPolicy: PreemptLowerPriority
      description: "Primary gateways."
    - name: batch
      value: 1000
      globalDefault: false
      preemptionPolicy: Never
      description: "Non-preempting batch workloads."
YAML
render -f "$vals" > "$out"
assert_eq "$(count_kind PriorityClass < "$out")" 2 "custom PriorityClass list count"
python3 - "$out" <<'PY' || fail "custom PriorityClass list contract"
import sys, yaml
pcs = {d["metadata"]["name"]: d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d.get("kind") == "PriorityClass"}
assert set(pcs) == {"axle-gateway", "axle-batch"}, pcs.keys()
assert pcs["axle-gateway"]["value"] == 200000
assert pcs["axle-gateway"]["preemptionPolicy"] == "PreemptLowerPriority"
assert pcs["axle-batch"]["value"] == 1000
assert pcs["axle-batch"]["preemptionPolicy"] == "Never"
print("custom PriorityClass list ok")
PY

# 5. Negative / fail-closed checks: value bounds, reserved prefix, invalid policy, duplicates, multiple defaults.
cat > "$vals" <<'YAML'
priorityClasses:
  enabled: true
  classes:
    - name: gateway
      value: 1000000001
YAML
! render -f "$vals" >/dev/null 2>&1 || fail "value > 1000000000 accepted"

cat > "$vals" <<'YAML'
priorityClasses:
  enabled: true
  classes:
    - name: gateway
      value: 2000000000
YAML
! render -f "$vals" >/dev/null 2>&1 || fail "system-cluster-critical value accepted"

cat > "$vals" <<'YAML'
priorityClasses:
  enabled: true
  classes:
    - name: gateway
      value: 100.5
YAML
! render -f "$vals" >/dev/null 2>&1 || fail "fractional value accepted"

cat > "$vals" <<'YAML'
priorityClasses:
  enabled: true
  classes:
    - name: gateway
YAML
! render -f "$vals" >/dev/null 2>&1 || fail "missing value accepted"

! render --set namePrefix=system >/dev/null 2>&1 || fail "reserved system- prefix accepted"

cat > "$vals" <<'YAML'
priorityClasses:
  enabled: true
  classes:
    - name: gateway
      value: 100000
      preemptionPolicy: Always
YAML
! render -f "$vals" >/dev/null 2>&1 || fail "invalid preemptionPolicy accepted"

cat > "$vals" <<'YAML'
priorityClasses:
  enabled: true
  classes:
    - name: gateway
      value: 100000
    - name: gateway
      value: 50000
YAML
! render -f "$vals" >/dev/null 2>&1 || fail "duplicate PriorityClass name accepted"

cat > "$vals" <<'YAML'
priorityClasses:
  enabled: true
  classes:
    - name: one
      value: 100
      globalDefault: true
    - name: two
      value: 200
      globalDefault: true
YAML
! render -f "$vals" >/dev/null 2>&1 || fail "multiple globalDefault=true PriorityClasses accepted"

cat > "$vals" <<'YAML'
priorityClasses:
  enabled: true
  classes:
    - name: Bad_Name
      value: 100000
YAML
! render -f "$vals" >/dev/null 2>&1 || fail "invalid DNS name accepted"

cat > "$vals" <<'YAML'
priorityClasses:
  enabled: true
  classes:
    - name: bad..dots
      value: 100000
YAML
! render -f "$vals" >/dev/null 2>&1 || fail "consecutive dots in name accepted"

cat > "$vals" <<'YAML'
priorityClasses:
  enabled: true
  classes:
    - name: gateway
      value: "100000"
YAML
! render -f "$vals" >/dev/null 2>&1 || fail "string value accepted"

cat > "$vals" <<'YAML'
priorityClasses:
  enabled: true
  classes:
    - name: gateway
      value: true
YAML
! render -f "$vals" >/dev/null 2>&1 || fail "boolean value accepted"

cat > "$vals" <<'YAML'
priorityClasses:
  enabled: true
  classes:
    - name: low
      value: -2147483649
YAML
! render -f "$vals" >/dev/null 2>&1 || fail "value < int32 min accepted"

cat > "$vals" <<'YAML'
priorityClasses:
  enabled: true
  classes:
    - name: low
      value: -100
      preemptionPolicy: Never
YAML
render -f "$vals" > "$out"
assert_eq "$(count_kind PriorityClass < "$out")" 1 "negative priority value allowed within int32"

pass
