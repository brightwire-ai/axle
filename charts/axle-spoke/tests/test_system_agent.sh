#!/usr/bin/env bash
# gateway.agents.systemAgentId -> agents.defaults.systemAgent.agentId: the owner of agent-less cron jobs, ambient
# heartbeats and plugin-discovered jobs. OpenClaw 2026.9.5 with a multi-agent roster and no owner logs "Agent-less
# cron job has no resolvable owner" every minute and keeps heartbeats disabled (Brightwire 2026-09-21).
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); cfg=$(mktemp)

render > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "default: systemAgent.agentId is main"
import json, sys
d = json.load(open(sys.argv[1]))["agents"]["defaults"]
assert d["systemAgent"] == {"agentId": "main"}, d.get("systemAgent")
PY

render --set gateway.agents.systemAgentId=ops > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "override renders the given id"
import json, sys
d = json.load(open(sys.argv[1]))["agents"]["defaults"]
assert d["systemAgent"] == {"agentId": "ops"}, d.get("systemAgent")
PY

render --set gateway.agents.systemAgentId= > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "empty string renders no systemAgent key"
import json, sys
d = json.load(open(sys.argv[1]))["agents"]["defaults"]
assert "systemAgent" not in d, d
PY
! render --set gateway.agents.systemAgentId=Not-Valid >/dev/null 2>&1 || fail "schema must reject an invalid agent id"
pass "system agent"
