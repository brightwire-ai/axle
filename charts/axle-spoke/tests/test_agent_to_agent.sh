#!/usr/bin/env bash
# Peer sends between a gateway's own agents (gateway.agents.agentToAgent, reviewer seat PRD 3.6):
# off by default with sessions visibility self; when enabled the base renders tools.agentToAgent
# {enabled, allow} and tools.sessions.visibility from values; the default model catalog carries the
# second family the reviewer seat runs on (R10).
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); cfg=$(mktemp)

render > "$out"; extract_base_config "$out" "$cfg"
python3 - "$out" "$cfg" <<'PY'
import sys, json, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
base_cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")
floor = json.loads(base_cm["data"]["agent-to-agent.floor.json"])
c = json.load(open(sys.argv[2]))
t = c["tools"]
assert t["agentToAgent"] == {"$include": "/home/node/.openclaw/overlay/agent-to-agent.local.json5"}, t["agentToAgent"]
assert floor == {"enabled": False}, floor
assert t["sessions"] == {"visibility": "self"}, t["sessions"]
ids = [m["id"] for m in c["models"]["providers"]["litellm"]["models"]]
assert ids == ["default", "gemini-2.5-pro", "max", "gemini-2.5-flash", "Auto"], ids
print("off by default; catalog default + gemini-2.5-pro + max + compaction models")
PY

render --set gateway.agents.agentToAgent.enabled=true \
  --set 'gateway.agents.agentToAgent.allow[0]=main' --set 'gateway.agents.agentToAgent.allow[1]=engineering' \
  --set 'gateway.agents.agentToAgent.allow[2]=reviewer' --set gateway.agents.sessionsVisibility=all > "$out"
extract_base_config "$out" "$cfg"
python3 - "$out" "$cfg" <<'PY'
import sys, json, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
base_cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")
floor = json.loads(base_cm["data"]["agent-to-agent.floor.json"])
c = json.load(open(sys.argv[2]))
t = c["tools"]
assert t["agentToAgent"] == {"$include": "/home/node/.openclaw/overlay/agent-to-agent.local.json5"}, t["agentToAgent"]
assert floor == {"enabled": True, "allow": ["main", "engineering", "reviewer"]}, floor
assert t["sessions"] == {"visibility": "all"}, t["sessions"]
assert "exec" in t["deny"], "exec stays denied with peer sends on"
print("enabled: roster floor and visibility all")
PY

render --set gateway.agents.agentToAgent.enabled=true > "$out"; extract_base_config "$out" "$cfg"
python3 - "$out" "$cfg" <<'PY'
import sys, json, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
base_cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")
floor = json.loads(base_cm["data"]["agent-to-agent.floor.json"])
c = json.load(open(sys.argv[2]))
assert c["tools"]["agentToAgent"] == {"$include": "/home/node/.openclaw/overlay/agent-to-agent.local.json5"}
assert floor == {"enabled": True, "allow": []}, floor
print("enabled without a list: empty allow (every agent of this gateway)")
PY
pass
