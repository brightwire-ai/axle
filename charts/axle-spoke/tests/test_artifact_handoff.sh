#!/usr/bin/env bash
# Artifact handoff is chart-owned. A minimal Mattermost spoke and an EC-style Teams
# multi-specialist spoke both render the plugin, and a values file that replaces
# plugins.allow, load.paths, entries or deny cannot drop it. compose-config then unions
# artifact_publish and artifact_office_package into exclusive tools.allow lists. An open
# list and an entry with no allow list stay as they are. Work-area isolation still refuses
# another persona, an arbitrary path and a symlink.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v node >/dev/null || { echo "SKIP: node not installed"; exit 0; }
out=$(mktemp); cfg=$(mktemp); work=$(mktemp -d)

packplug=$(mktemp)
cat > "$packplug" <<'YAML'
pack:
  plugins:
    - litellm-end-user
    - outbound-identity-guard
    - deployment-profile
    - control-api
YAML

block=$(mktemp)
cat > "$block" <<'YAML'
gateway:
  baseConfigOverrides:
    plugins:
      allow:
        - policy-engine
      load:
        paths:
          - /axle/plugins-builtin/policy-engine
      entries:
        artifact-outbox:
          enabled: false
          config:
            enabled: false
      deny:
        - artifact-outbox
YAML

assert_plugin() {
  python3 - "$1" <<'PY'
import json, sys
p = json.load(open(sys.argv[1]))["plugins"]
assert "artifact-outbox" in p["allow"], p["allow"]
assert "/axle/plugins-builtin/artifact-outbox" in p["load"]["paths"], p["load"]["paths"]
assert "artifact-outbox" not in p.get("deny", []), p.get("deny")
entry = p["entries"]["artifact-outbox"]
assert entry["enabled"] is True, entry
assert entry["config"]["enabled"] is True, entry
PY
}

# Minimal spoke: Mattermost, lite, one persona. pack.plugins replaces the chart default.
render --set profile=lite --set tenant.hostname=example.test \
  --set gateway.channels.mattermost.enabled=true \
  -f "$packplug" > "$out"
extract_base_config "$out" "$cfg"
assert_plugin "$cfg"
python3 - "$cfg" "$out" <<'PY'
import json, sys, yaml
c = json.load(open(sys.argv[1]))
assert c["channels"]["mattermost"]["enabled"] is True
assert c["channels"]["msteams"]["enabled"] is False
assert "control-api" in c["plugins"]["allow"], c["plugins"]["allow"]
docs = [d for d in yaml.safe_load_all(open(sys.argv[2])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
init = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")
script = init["args"][0]
assert "# artifact-handoff-allow" in script
assert "persona policy:" not in script
assert script.index("model standard: wrote") < script.index("# artifact-handoff-allow")
PY

# EC-style spoke: Teams, standard, several personas, SharePoint clients, pack refresh on.
# baseConfigOverrides replaces the plugin slices and turns the entry off. The chart puts it back.
render --set profile=standard --set tenant.hostname=example.test \
  --set gateway.channels.msteams.enabled=true \
  --set gateway.agents.agentToAgent.enabled=true \
  --set gateway.agents.sessionsVisibility=all \
  --set gateway.mcpPersonaClients.enabled=true \
  --set gateway.mcpPersonaClients.personas[0]=main \
  --set gateway.mcpPersonaClients.personas[1]=marketing \
  --set gateway.mcpPersonaClients.personas[2]=engineering \
  --set gateway.mcpPersonaClients.personas[3]=reviewer \
  --set documents.provider=sharepoint \
  --set pack.refreshPersonaPolicy=true \
  -f "$block" > "$out"
extract_base_config "$out" "$cfg"
assert_plugin "$cfg"
python3 - "$cfg" "$out" "$work/refresh.mjs" <<'PY'
import json, sys, yaml
c = json.load(open(sys.argv[1]))
assert c["channels"]["msteams"]["enabled"] is True
assert c["channels"]["mattermost"]["enabled"] is False
# The values file replaced plugins.allow and load.paths. The chart puts the handoff and the
# bundled document-extract plugin back. Pack plugins stay dropped.
assert c["plugins"]["allow"] == ["policy-engine", "artifact-outbox", "document-extract"], c["plugins"]["allow"]
assert c["plugins"]["load"]["paths"] == [
    "/axle/plugins-builtin/policy-engine",
    "/axle/plugins-builtin/artifact-outbox",
], c["plugins"]["load"]["paths"]
assert c["plugins"]["deny"] == ["codex"], c["plugins"]["deny"]
srv = c["mcp"]["servers"]
for persona in ("main", "marketing", "engineering", "reviewer"):
    e = srv[f"sharepoint-{persona}"]
    assert e["headers"] == {"X-Axle-Persona": persona}, e
assert "policy-engine" in c["plugins"]["allow"]
docs = [d for d in yaml.safe_load_all(open(sys.argv[2])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
init = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")
script = init["args"][0]
assert script.index("Persona policy") < script.index("# artifact-handoff-allow")
assert script.index("model standard: wrote") < script.index("# artifact-handoff-allow")
marker = script.index("# artifact-handoff-allow")
start = script.index("node --input-type=module - <<'JS'\n", marker) + len("node --input-type=module - <<'JS'\n")
end = script.index("\nJS\n", start)
open(sys.argv[3], "w").write(script[start:end] + "\n")
PY

mkdir -p "$work/oc/node_modules/json5" "$work/overlay"
echo '{"name":"openclaw"}' > "$work/oc/package.json"
echo '{"name":"json5","main":"index.mjs"}' > "$work/oc/node_modules/json5/package.json"
echo "import { parseJson5 } from '${REPO_DIR}/services/sidecar/src/json5.js'; export default { parse: parseJson5 };" \
  > "$work/oc/node_modules/json5/index.mjs"

cat > "$work/minimal.json5" <<'J5'
// minimal Mattermost spoke, one persona, exclusive allow
{
  entries: {
    main: { name: "Main", tools: { allow: ["read", "message", "memory_search"], deny: ["exec"], fs: { workspaceOnly: true } } },
  },
}
J5
cat > "$work/ec.json5" <<'J5'
// EC-style Teams spoke: pack seats plus specialists, exclusive allow lists
{
  entries: {
    main: { tools: { allow: ["read", "message", "sessions_send", "sharepoint-main__*"] } },
    marketing: { tools: { allow: ["read", "write", "memory_search", "sharepoint-marketing__*"], deny: ["message", "exec", "process", "gateway"], fs: { workspaceOnly: true } } },
    engineering: { tools: { allow: ["read", "write"] } },
    reviewer: { tools: { allow: ["*"] } },
    scribe: { name: "Scribe" },
  },
}
J5

run_merge() {
  rm -rf "$work/overlay"
  mkdir -p "$work/overlay"
  cp "$1" "$work/overlay/agents.local.json5"
  OPENCLAW_ROOT="$work/oc" OVERLAY="$work/overlay" node --input-type=module - < "$work/refresh.mjs"
}

log=$(run_merge "$work/minimal.json5")
echo "$log" | grep -q 'main.tools.allow' || fail "minimal main allow not updated ($log)"
log=$(run_merge "$work/ec.json5")
echo "$log" | grep -q 'main.tools.allow' || fail "EC main allow not updated ($log)"
echo "$log" | grep -q 'marketing.tools.allow' || fail "EC marketing allow not updated ($log)"
echo "$log" | grep -q 'engineering.tools.allow' || fail "EC engineering allow not updated ($log)"
echo "$log" | grep -q 'reviewer.tools.allow' && fail "open reviewer allow was rewritten ($log)"
echo "$log" | grep -q 'scribe.tools.allow' && fail "scribe with no allow list was given one ($log)"
cp "$work/overlay/agents.local.json5" "$work/ec-once.json5"
log=$(run_merge "$work/ec-once.json5")
echo "$log" | grep -q 'artifact handoff: keep' || fail "second boot rewrote an unchanged roster ($log)"

node --input-type=module - "$work/overlay/agents.local.json5" <<JS || fail "merged allow lists"
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { parseJson5 } from "${REPO_DIR}/services/sidecar/src/json5.js";
const e = parseJson5(readFileSync(process.argv[2], "utf8")).entries;
const handoff = ["artifact_publish", "artifact_office_package"];
for (const id of ["main", "marketing", "engineering"]) {
  for (const tool of handoff) assert.ok(e[id].tools.allow.includes(tool), id + " " + tool);
}
assert.deepEqual(e.reviewer.tools.allow, ["*"]);
assert.equal(e.scribe.tools, undefined);
assert.ok(e.main.tools.allow.includes("read") && e.main.tools.allow.includes("sessions_send"));
assert.ok(e.marketing.tools.allow.includes("sharepoint-marketing__*"));
assert.deepEqual(e.marketing.tools.deny, ["message", "exec", "process", "gateway"]);
assert.equal(e.marketing.tools.fs.workspaceOnly, true);
JS

# The minimal roster is checked on its own file. The EC run above replaced the overlay.
log=$(run_merge "$work/minimal.json5")
node --input-type=module - "$work/overlay/agents.local.json5" <<JS || fail "minimal allow list"
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { parseJson5 } from "${REPO_DIR}/services/sidecar/src/json5.js";
const main = parseJson5(readFileSync(process.argv[2], "utf8")).entries.main;
for (const tool of ["read", "message", "memory_search", "artifact_publish", "artifact_office_package"]) {
  assert.ok(main.tools.allow.includes(tool), tool);
}
assert.deepEqual(main.tools.deny, ["exec"]);
assert.equal(main.tools.fs.workspaceOnly, true);
assert.equal(Object.keys(parseJson5(readFileSync(process.argv[2], "utf8")).entries).join(","), "main");
JS

node --input-type=commonjs - <<JS || fail "work-area isolation"
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const store = require("${REPO_DIR}/plugins/artifact-outbox/dist/store.js");
const { solidPng } = require("${REPO_DIR}/plugins/artifact-outbox/dist/png.js");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "axle-handoff-"));
const state = path.join(root, "state");
const main = path.join(root, "workspace");
const marketing = path.join(main, "marketing");
fs.mkdirSync(path.join(marketing, "site-renders"), { recursive: true });
fs.mkdirSync(path.join(main, "notes"), { recursive: true });
fs.mkdirSync(path.join(state, "media", "outbound"), { recursive: true });
const png = solidPng(1200, 1200);
const tile = path.join(marketing, "site-renders", "tile.png");
fs.writeFileSync(tile, png);
fs.writeFileSync(path.join(main, "notes", "own.png"), png);
const outside = path.join(root, "outside.png");
fs.writeFileSync(outside, png);
const link = path.join(marketing, "escape.png");
fs.symlinkSync(outside, link);
const workspaces = { main, marketing };
function publish(agentId, sourcePath) {
  return store.publishFile({
    sourcePath, agentId, workspaceDir: workspaces[agentId], workspaces, stateDir: state, now: 1700000000000,
  });
}
(async () => {
  await assert.rejects(() => publish("main", tile), /another persona/);
  await assert.rejects(() => publish("marketing", outside), /outside this persona/);
  await assert.rejects(() => publish("marketing", "/etc/passwd"), /not available|outside this persona/);
  await assert.rejects(() => publish("marketing", link), /outside this persona|not available/);
  const own = await publish("marketing", tile);
  assert.match(own.handle, /^axle-artifact:[0-9a-f]{32}$/);
  assert.equal(JSON.stringify(own).includes(marketing), false);
  assert.equal(own.width, 1200);
  fs.rmSync(root, { recursive: true, force: true });
})().catch((err) => { console.error(err); process.exit(1); });
JS

# The layout above lists marketing's workspace, so the parent directory is not the
# only match. A migrated spoke does not: main's workspace is the workspace root, and
# a runtime specialist has no workspace key. The rendered file is still
# workspace/<id>/site-renders/<sha16>.png. That path has to publish, and main still
# cannot publish it.
node --input-type=commonjs - <<JS || fail "migrated work-area handoff"
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const store = require("${REPO_DIR}/plugins/artifact-outbox/dist/store.js");
const { solidPng } = require("${REPO_DIR}/plugins/artifact-outbox/dist/png.js");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "axle-handoff-ec-"));
const state = path.join(root, "openclaw", "runtime");
const workspace = path.join(root, "openclaw", "workspace");
const marketing = path.join(workspace, "marketing");
const engineering = path.join(workspace, "personas", "engineering");
fs.mkdirSync(path.join(state, "media", "outbound"), { recursive: true });
fs.mkdirSync(path.join(marketing, "site-renders"), { recursive: true });
fs.mkdirSync(engineering, { recursive: true });
const png = solidPng(1200, 1200);
const tile = path.join(marketing, "site-renders", crypto.createHash("sha256").update(png).digest("hex").slice(0, 16) + ".png");
fs.writeFileSync(tile, png);
const workspaces = { main: workspace, engineering };
const rosterIds = ["main", "marketing", "engineering", "reviewer"];
function publish(agentId, sourcePath, workspaceDir) {
  return store.publishFile({
    sourcePath, agentId, workspaceDir, workspaces, rosterIds, stateDir: state, now: 1700000000000,
  });
}
(async () => {
  const own = await publish("marketing", tile, marketing);
  assert.equal(own.width, 1200);
  assert.equal(JSON.stringify(own).includes("site-renders"), false);
  const message = await store.rewriteToolParams("message", { action: "send", media: own.handle, filePath: own.handle }, { stateDir: state, now: 1700000000000, agentId: "marketing" });
  assert.match(message.media, /axle-artifacts\\/[0-9a-f]{32}\\.png$/);
  assert.match(message.filePath, /axle-artifacts\\/[0-9a-f]{32}\\.png$/);
  const upload = await store.rewriteToolParams("sharepoint_upload_file", { name: "tile.png", content_base64: own.handle }, { stateDir: state, now: 1700000000000, agentId: "marketing" });
  assert.equal(Buffer.from(upload.content_base64, "base64").equals(png), true);
  await assert.rejects(() => publish("main", tile, workspace), /another persona/);
  await assert.rejects(() => publish("marketing", path.join(root, "outside.png"), marketing), /not available|outside this persona/);
  fs.rmSync(root, { recursive: true, force: true });
})().catch((err) => { console.error(err); process.exit(1); });
JS

rm -rf "$work" "$out" "$cfg" "$packplug" "$block"
pass
