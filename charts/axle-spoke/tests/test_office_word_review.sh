#!/usr/bin/env bash
# Default spoke seat reachability for pinned Word review:
# 1. Default spoke (without office-documents in pack.plugins) does not load office-word-review.
# 2. Plugin-only spoke automatically loads /axle/plugins-builtin/office-word-review with
#    allowedAgents copied from pack.pluginConfig.office-documents.allowedAgents.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v node >/dev/null || { echo "SKIP: node not installed"; exit 0; }

out=$(mktemp)
cfg=$(mktemp)
plugvals=$(mktemp)
trap 'rm -f "$out" "$cfg" "$plugvals"' EXIT

render > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
p = json.load(open(sys.argv[1]))["plugins"]
assert "office-word-review" not in p["allow"], p["allow"]
assert "/axle/plugins-builtin/office-word-review" not in p["load"]["paths"], p["load"]["paths"]
assert "office-word-review" not in p["entries"], p["entries"]
print("default spoke: office-word-review off")
PY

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

render -f "$plugvals" --set documents.provider=none --set gateway.mcpPersonaClients.enabled=false \
  --set sidecar.mcpJwt.proxyPort=8091 > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))
p = c["plugins"]
assert "office-documents" in p["allow"], p["allow"]
assert "office-word-review" in p["allow"], p["allow"]
assert "/axle/plugins-builtin/office-word-review" in p["load"]["paths"], p["load"]["paths"]
entry = p["entries"]["office-word-review"]
assert entry["enabled"] is True, entry
assert entry["config"]["allowedAgents"] == ["main"], entry
assert entry["config"]["mcpUrl"] == "http://127.0.0.1:8091/mcp/sharepoint", entry
print("plugin-only spoke: office-word-review wired on loopback port 8091")
PY

node --test "${REPO_DIR}/plugins/office-word-review/test/office-word-review.test.js"
pass
