#!/usr/bin/env bash
# policy.turnReadBudget defaults off (omitted from axle-policy policy.json) and renders
# configurable per-role limits when enabled.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
trap 'rm -f "$out"' EXIT

# Default render omits turnReadBudget from policy.json.
render > "$out"
python3 - "$out" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "axle-policy")
pol = json.loads(cm["data"]["policy.json"])
assert "turnReadBudget" not in pol, pol
print("policy turnReadBudget default off")
PY

# Enabled render includes configured role limits.
render \
  --set policy.turnReadBudget.enabled=true \
  --set policy.turnReadBudget.limitsByRole.maintenance-inventory.maxReads=25 \
  --set policy.turnReadBudget.limitsByRole.maintenance-inventory.maxDiscovery=10 \
  --set policy.turnReadBudget.limitsByRole.authorized-review.maxReads=120 \
  --set policy.turnReadBudget.limitsByRole.authorized-review.maxDiscovery=30 \
  > "$out"
python3 - "$out" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "axle-policy")
pol = json.loads(cm["data"]["policy.json"])
budget = pol["turnReadBudget"]
assert budget["enabled"] is True, budget
assert budget["limitsByRole"]["maintenance-inventory"] == {"maxReads": 25, "maxDiscovery": 10}, budget
assert budget["limitsByRole"]["authorized-review"] == {"maxReads": 120, "maxDiscovery": 30}, budget
print("policy turnReadBudget enabled")
PY
pass
