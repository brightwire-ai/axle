#!/usr/bin/env bash
# Default spoke seat reachability for Word accept-tracked-changes:
# 1. Default spoke (without office-documents in pack.plugins) does not load office-document-accept.
# 2. Plugin-only spoke (pack.plugins includes office-documents, mcp.local.json5 is {}, documents.provider=none)
#    automatically loads /axle/plugins-builtin/office-document-accept with allowedAgents copied from
#    pack.pluginConfig.office-documents.allowedAgents and loopback mcpUrl on sidecar.mcpJwt.proxyPort.
# 3. Persona-client SharePoint spoke (documents.provider=sharepoint, gateway.mcpPersonaClients.enabled=true)
#    renders mcp.servers.sharepoint-main, and spoke-base defaults/agents.local.json5 allows
#    office_document_accept, sharepoint-main__sharepoint_word_accept_tracked_changes, and
#    sharepoint__sharepoint_word_accept_tracked_changes on main without widening other SharePoint tools.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v node >/dev/null || { echo "SKIP: node not installed"; exit 0; }

out=$(mktemp)
cfg=$(mktemp)
plugvals=$(mktemp)
trap 'rm -f "$out" "$cfg" "$plugvals"' EXIT

# 1. Default spoke: office-documents not enabled -> office-document-accept stays unloaded.
render > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
p = json.load(open(sys.argv[1]))["plugins"]
assert "office-document-accept" not in p["allow"], p["allow"]
assert "/axle/plugins-builtin/office-document-accept" not in p["load"]["paths"], p["load"]["paths"]
assert "office-document-accept" not in p["entries"], p["entries"]
print("default spoke: office-document-accept off")
PY

# 2. Plugin-only spoke: office-documents in pack.plugins, no sharepoint MCP server configured.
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
assert "office-document-accept" in p["allow"], p["allow"]
assert "/axle/plugins-builtin/office-document-accept" in p["load"]["paths"], p["load"]["paths"]
entry = p["entries"]["office-document-accept"]
assert entry["enabled"] is True, entry
assert entry["config"]["allowedAgents"] == ["main"], entry
assert entry["config"]["mcpUrl"] == "http://127.0.0.1:8091/mcp/sharepoint", entry
srv = c["mcp"]["servers"]
assert "sharepoint" not in srv and "sharepoint-main" not in srv, srv
print("plugin-only spoke: office-document-accept wired on loopback port 8091")
PY

# 2b. Explicit empty allowedAgents override on office-document-accept stays fail-closed.
render -f "$plugvals" --set-json 'pack.pluginConfig.office-document-accept={"allowedAgents":[]}' > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
entry = json.load(open(sys.argv[1]))["plugins"]["entries"]["office-document-accept"]
assert entry["config"]["allowedAgents"] == [], entry
print("explicit empty override: allowedAgents stays []")
PY

# 3. Persona-client SharePoint spoke: documents.provider=sharepoint + mcpPersonaClients renders sharepoint-main.
render --set documents.provider=sharepoint --set gateway.mcpPersonaClients.enabled=true \
  --set 'gateway.mcpPersonaClients.personas[0]=main' \
  --set 'gateway.mcpPersonaClients.personas[1]=engineering' \
  --set 'gateway.mcpPersonaClients.personas[2]=reviewer' > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
srv = json.load(open(sys.argv[1]))["mcp"]["servers"]
assert "sharepoint-main" in srv, srv
assert srv["sharepoint-main"]["url"] == "http://127.0.0.1:8090/mcp/sharepoint", srv["sharepoint-main"]
assert srv["sharepoint-main"]["headers"] == {"X-Axle-Persona": "main"}, srv["sharepoint-main"]
print("sharepoint-main spoke: sharepoint-main MCP client rendered")
PY

# 4. Run the plugin unit + spoke-path policy & redline->accept tests.
node --test "${REPO_DIR}/plugins/office-document-accept/test/office-document-accept.test.js"
pass
