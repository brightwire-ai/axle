#!/usr/bin/env bash
# gateway.userCron is off by default. On, the chart loads the user-cron plugin and
# refuses a woken-turn tool list that includes the scheduler or exec.
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
render > "$out"
cfg=$(mktemp)
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))
assert "user-cron" not in c["plugins"]["allow"], c["plugins"]["allow"]
assert "/axle/plugins-builtin/user-cron" not in c["plugins"]["load"]["paths"]
assert "user-cron" not in c["plugins"]["entries"]
assert c["tools"]["deny"] == ["exec", "process", "openclaw", "gateway"]
print("user cron default off")
PY

render --set gateway.userCron.enabled=true > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))
assert c["plugins"]["allow"].count("user-cron") == 1
assert c["plugins"]["load"]["paths"].count("/axle/plugins-builtin/user-cron") == 1
entry = c["plugins"]["entries"]["user-cron"]
assert entry["enabled"] is True
assert entry["hooks"]["allowConversationAccess"] is True
cfg = entry["config"]
assert cfg["enabled"] is True
assert cfg["maxJobsPerUser"] == 20
assert cfg["maxJobsGateway"] == 2000
assert cfg["minIntervalSeconds"] == 900
assert cfg["timeoutSeconds"] == 300
assert cfg["model"] == "litellm/default"
assert cfg["agentId"] == "main"
assert cfg["toolsAllow"] == ["read", "memory_search", "memory_get"]
assert "cron" not in c["tools"]["deny"]
print("user cron enabled")
PY

render --set gateway.userCron.enabled=true --set gateway.userCron.model=litellm/kimi-k3-high --set gateway.userCron.maxJobsPerUser=5 --set gateway.userCron.maxJobsGateway=50 --set gateway.userCron.minIntervalSeconds=3600 > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
cfg = json.load(open(sys.argv[1]))["plugins"]["entries"]["user-cron"]["config"]
assert cfg["model"] == "litellm/kimi-k3-high"
assert cfg["maxJobsPerUser"] == 5
assert cfg["maxJobsGateway"] == 50
assert cfg["minIntervalSeconds"] == 3600
print("user cron overrides")
PY

err=$(mktemp)
if render --set gateway.userCron.enabled=true --set gateway.userCron.toolsAllow[0]=cron >"$err" 2>&1; then
  fail "toolsAllow cron must fail the render"
fi
assert_grep 'toolsAllow must not include cron' "$err" "render error names the refused tool"
pass
