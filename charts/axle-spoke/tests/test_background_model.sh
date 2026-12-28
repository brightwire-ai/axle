#!/usr/bin/env bash
# Background work on the best-value default (Casey 2026-10-01): heartbeats and cron jobs run on litellm/default unless a
# spoke overrides them; an empty value renders nothing (OpenClaw default).
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); cfg=$(mktemp)
render > "$out"; extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))["agents"]["defaults"]
assert d["heartbeat"] == {"model": "litellm/default"}, d.get("heartbeat")
print("heartbeat on litellm/default by default")
PY
assert_grep '"defaultModel": *"litellm/default"' "$out" "cron jobs default to litellm/default"
render --set gateway.agents.heartbeatModel= --set pack.crons.defaultModel= > "$out"; extract_base_config "$out" "$cfg"
python3 -c 'import json,sys; d=json.load(open(sys.argv[1]))["agents"]["defaults"]; assert "heartbeat" not in d, d["heartbeat"]' "$cfg" || fail "empty heartbeatModel renders nothing"
assert_grep '"defaultModel": *""' "$out" "empty cron defaultModel keeps the agent default"
render --set gateway.agents.heartbeatModel=litellm/glm-5.3 > "$out"; extract_base_config "$out" "$cfg"
python3 -c 'import json,sys; d=json.load(open(sys.argv[1]))["agents"]["defaults"]; assert d["heartbeat"]["model"]=="litellm/glm-5.3"' "$cfg" || fail "override"
rm -f "$out" "$cfg"
pass
