#!/usr/bin/env bash
# policy.turnReadBudget defaults off (omitted from axle-policy policy.json and no hooks grant),
# requires defaultLimits when enabled, and grants policy-engine allowConversationAccess when enabled.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
cfg=$(mktemp)
trap 'rm -f "$out" "$cfg"' EXIT

# 1. Default render omits turnReadBudget from policy.json and leaves policy-engine without hooks.
render > "$out"
extract_base_config "$out" "$cfg"
python3 - "$out" "$cfg" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "axle-policy")
pol = json.loads(cm["data"]["policy.json"])
assert "turnReadBudget" not in pol, pol
base = json.load(open(sys.argv[2]))
pe = base["plugins"]["entries"]["policy-engine"]
assert "hooks" not in pe, pe
print("policy turnReadBudget default off")
PY

# 2. Enabled render WITHOUT defaultLimits must fail.
if render \
  --set policy.turnReadBudget.enabled=true \
  --set policy.turnReadBudget.limitsByRole.main.maxReads=25 \
  --set policy.turnReadBudget.limitsByRole.main.maxDiscovery=10 \
  > "$out" 2>/dev/null; then
  fail "expected render to fail when policy.turnReadBudget.enabled=true without defaultLimits"
fi
echo "policy turnReadBudget requires defaultLimits"

# 3. Enabled render WITH defaultLimits includes limits and grants hooks.allowConversationAccess.
render \
  --set policy.turnReadBudget.enabled=true \
  --set policy.turnReadBudget.defaultLimits.maxReads=40 \
  --set policy.turnReadBudget.defaultLimits.maxDiscovery=15 \
  --set policy.turnReadBudget.limitsByRole.main.maxReads=40 \
  --set policy.turnReadBudget.limitsByRole.main.maxDiscovery=15 \
  --set 'policy.turnReadBudget.limitsByRole.cron\:maintenance-inventory.maxReads=25' \
  --set 'policy.turnReadBudget.limitsByRole.cron\:maintenance-inventory.maxDiscovery=10' \
  > "$out"
extract_base_config "$out" "$cfg"
python3 - "$out" "$cfg" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "axle-policy")
pol = json.loads(cm["data"]["policy.json"])
budget = pol["turnReadBudget"]
assert budget["enabled"] is True, budget
assert budget["defaultLimits"] == {"maxReads": 40, "maxDiscovery": 15}, budget
assert budget["limitsByRole"]["main"] == {"maxReads": 40, "maxDiscovery": 15}, budget
assert budget["limitsByRole"]["cron:maintenance-inventory"] == {"maxReads": 25, "maxDiscovery": 10}, budget
base = json.load(open(sys.argv[2]))
pe = base["plugins"]["entries"]["policy-engine"]
assert pe["hooks"]["allowConversationAccess"] is True, pe
print("policy turnReadBudget enabled")
PY

# 4. adminPolicies turn_read_budget without defaultLimits must fail render.
if render \
  --set 'policy.adminPolicies[0].type=turn_read_budget' \
  --set 'policy.adminPolicies[0].limitsByRole.main.maxReads=25' \
  --set 'policy.adminPolicies[0].limitsByRole.main.maxDiscovery=10' \
  > "$out" 2>/dev/null; then
  fail "expected render to fail when adminPolicies turn_read_budget lacks defaultLimits"
fi
echo "adminPolicies turn_read_budget requires defaultLimits"

# 5. adminPolicies turn_read_budget with defaultLimits renders and grants hooks.
render \
  --set 'policy.adminPolicies[0].type=turn_read_budget' \
  --set 'policy.adminPolicies[0].defaultLimits.maxReads=40' \
  --set 'policy.adminPolicies[0].defaultLimits.maxDiscovery=15' \
  --set 'policy.adminPolicies[0].limitsByRole.main.maxReads=25' \
  --set 'policy.adminPolicies[0].limitsByRole.main.maxDiscovery=10' \
  > "$out"
extract_base_config "$out" "$cfg"
python3 - "$out" "$cfg" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "axle-policy")
pol = json.loads(cm["data"]["policy.json"])
entry = next(p for p in pol["adminPolicies"] if p.get("type") == "turn_read_budget")
assert entry["defaultLimits"] == {"maxReads": 40, "maxDiscovery": 15}, entry
base = json.load(open(sys.argv[2]))
pe = base["plugins"]["entries"]["policy-engine"]
assert pe["hooks"]["allowConversationAccess"] is True, pe
print("adminPolicies turn_read_budget enabled")
PY
pass
