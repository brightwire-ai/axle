#!/usr/bin/env bash
# Default spoke seat reachability for governed PPTX slide duplication:
# 1. Default spoke (without office-documents in pack.plugins) does not load office-pptx-duplicate.
# 2. Plugin-only spoke (pack.plugins includes office-documents) automatically loads
#    /axle/plugins-builtin/office-pptx-duplicate with allowedAgents copied from
#    pack.pluginConfig.office-documents.allowedAgents.
# 3. Explicit empty allowedAgents override stays fail-closed.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v node >/dev/null || { echo "SKIP: node not installed"; exit 0; }

out=$(mktemp)
cfg=$(mktemp)
plugvals=$(mktemp)
trap 'rm -f "$out" "$cfg" "$plugvals"' EXIT

# 1. Default spoke: office-documents not enabled -> office-pptx-duplicate stays unloaded.
render > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
p = json.load(open(sys.argv[1]))["plugins"]
assert "office-pptx-duplicate" not in p["allow"], p["allow"]
assert "/axle/plugins-builtin/office-pptx-duplicate" not in p["load"]["paths"], p["load"]["paths"]
assert "office-pptx-duplicate" not in p["entries"], p["entries"]
print("default spoke: office-pptx-duplicate off")
PY

# 2. Plugin-only spoke: office-documents in pack.plugins.
cat > "$plugvals" <<'YAML'
pack:
  plugins:
    - litellm-end-user
    - outbound-identity-guard
    - deployment-profile
    - office-documents
  pluginConfig:
    office-documents:
      allowedAgents:
        - main
YAML

render -f "$plugvals" --set documents.provider=none --set gateway.mcpPersonaClients.enabled=false > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))
p = c["plugins"]
assert "office-documents" in p["allow"], p["allow"]
assert "office-pptx-duplicate" in p["allow"], p["allow"]
assert "/axle/plugins-builtin/office-pptx-duplicate" in p["load"]["paths"], p["load"]["paths"]
entry = p["entries"]["office-pptx-duplicate"]
assert entry["enabled"] is True, entry
assert entry["config"]["allowedAgents"] == ["main"], entry
print("plugin-only spoke: office-pptx-duplicate wired")
PY

# 3. Explicit empty allowedAgents override stays fail-closed.
render -f "$plugvals" --set-json 'pack.pluginConfig.office-pptx-duplicate={"allowedAgents":[]}' > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
entry = json.load(open(sys.argv[1]))["plugins"]["entries"]["office-pptx-duplicate"]
assert entry["config"]["allowedAgents"] == [], entry
print("explicit empty override: allowedAgents stays []")
PY

node --test "${REPO_DIR}/plugins/office-pptx-duplicate/test/office-pptx-duplicate.test.js"
pass
