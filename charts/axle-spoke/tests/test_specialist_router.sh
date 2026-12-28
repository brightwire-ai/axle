#!/usr/bin/env bash
# gateway.specialistRouter is off by default. On, the chart loads the specialist-router
# plugin from /axle/plugins-builtin/specialist-router with the overlay index path.
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
render > "$out"
cfg=$(mktemp)
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))
assert "specialist-router" not in c["plugins"]["allow"], c["plugins"]["allow"]
assert "/axle/plugins-builtin/specialist-router" not in c["plugins"]["load"]["paths"]
assert "specialist-router" not in c["plugins"]["entries"]
print("specialist router default off")
PY

render --set gateway.specialistRouter.enabled=true > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))
assert c["plugins"]["allow"].count("specialist-router") == 1
assert c["plugins"]["load"]["paths"].count("/axle/plugins-builtin/specialist-router") == 1
entry = c["plugins"]["entries"]["specialist-router"]
assert entry["enabled"] is True
cfg = entry["config"]
assert cfg["enabled"] is True
assert cfg["specialistsPath"] == "/home/node/.openclaw/overlay/specialists.local.json5"
assert cfg["dispatchMode"] == "sessions_send"
assert cfg["requestSessions"] is False
assert cfg["waitTimeoutMs"] == 0
assert cfg["allowedCallers"] == ["main"]
print("specialist router enabled")
PY

render \
  --set gateway.specialistRouter.enabled=true \
  --set gateway.specialistRouter.dispatchMode=subagent \
  --set gateway.specialistRouter.requestSessions=true \
  --set gateway.specialistRouter.waitTimeoutMs=15000 > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
cfg = json.load(open(sys.argv[1]))["plugins"]["entries"]["specialist-router"]["config"]
assert cfg["dispatchMode"] == "subagent"
assert cfg["requestSessions"] is True
assert cfg["waitTimeoutMs"] == 15000
print("specialist router overrides")
PY

python3 - "$out" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "axle-policy")
pol = json.loads(cm["data"]["policy.json"])
assert "specialistRedirects" not in pol, pol
print("policy specialistRedirects default off")
PY

render --set policy.specialistRedirects=true > "$out"
python3 - "$out" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "axle-policy")
pol = json.loads(cm["data"]["policy.json"])
assert pol["specialistRedirects"] is True, pol
assert pol["specialistsPath"] == "/home/node/.openclaw/overlay/specialists.local.json5", pol
print("policy specialistRedirects enabled")
PY
pass
