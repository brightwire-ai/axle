#!/usr/bin/env bash
# Persona policy refresh (gateway templates PRD F3/F4, card GT04): with pack.refreshPersonaPolicy, compose-config
# copies skills, tools and subagents of every entry in the pack's defaults/agents.local.json5 onto the live overlay
# on every boot. A pack entry that omits model leaves a Control API model in place (seat-model replacement is
# test_seat_model_refresh.sh). Name, description and identity stay. Pack entries the overlay lacks are added.
# Entries the pack does not declare are left alone. Runs the rendered script with node against a scratch overlay.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v node >/dev/null || { echo "SKIP: node not installed"; exit 0; }
out=$(mktemp); work=$(mktemp -d)

render > "$out"
assert_not_grep 'persona policy' "$out" "persona policy refresh is off by default"

render --set pack.refreshPersonaPolicy=true > "$out"
python3 - "$out" "$work/refresh.mjs" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
init = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")
script = init["args"][0]
start = script.index("node --input-type=module - <<'JS'\n") + len("node --input-type=module - <<'JS'\n")
end = script.index("\nJS\n", start)
open(sys.argv[2], "w").write(script[start:end] + "\n")
assert script.index("compose-config ok") < start, "policy refresh runs after the seed step"
PY

# OpenClaw's json5 is not installed here: resolve "json5" to the sidecar's parser through a stand-in OPENCLAW_ROOT.
mkdir -p "$work/oc/node_modules/json5" "$work/overlay"
echo '{"name":"openclaw"}' > "$work/oc/package.json"
echo '{"name":"json5","main":"index.mjs"}' > "$work/oc/node_modules/json5/package.json"
echo "import { parseJson5 } from '${REPO_DIR}/services/sidecar/src/json5.js'; export default { parse: parseJson5 };" \
  > "$work/oc/node_modules/json5/index.mjs"
cat > "$work/pack-agents.json5" <<'J5'
// pack seed
{
  entries: {
    main: { name: 'Pack Main', skills: ['board-conventions'], tools: { allow: ['read', 'planka-main__*'], fs: { workspaceOnly: true } },
            subagents: { allowAgents: ['engineering'], model: 'litellm/default' } },
    engineering: { name: 'Engineering', tools: { allow: ['read'] } },
  },
}
J5
cat > "$work/overlay/agents.local.json5" <<'J5'
// Tenant-owned overlay (agents.local.json5). Written by the Axle sidecar
{ "entries": {
  "main": { "name": "Renamed by the tenant", "model": "litellm/claude", "skills": ["old"], "tools": { "allow": ["*"] } },
  "ops": { "name": "Ops", "tools": { "allow": ["exec"] } }
} }
J5
run() { OPENCLAW_ROOT="$work/oc" PACK_AGENTS="$work/pack-agents.json5" OVERLAY="$work/overlay" node --input-type=module - < "$work/refresh.mjs"; }
log=$(run)
echo "$log" | grep -q 'main.tools refreshed from the pack' || fail "main tools refreshed ($log)"
echo "$log" | grep -q 'engineering added from the pack' || fail "missing pack entry added ($log)"
[ -f "$work/overlay/.agents.local.json5.prev" ] || fail "previous overlay kept as .prev"
node --input-type=module - "$work/overlay/agents.local.json5" <<JS || fail "refreshed overlay content"
import { readFileSync } from "node:fs";
import { parseJson5 } from "${REPO_DIR}/services/sidecar/src/json5.js";
import assert from "node:assert/strict";
const e = parseJson5(readFileSync(process.argv[2], "utf8")).entries;
assert.equal(e.main.name, "Renamed by the tenant", "Control API name kept");
assert.equal(e.main.model, "litellm/claude", "Control API model kept");
assert.deepEqual(e.main.skills, ["board-conventions"], "pack skills replace");
assert.deepEqual(e.main.tools, { allow: ["read", "planka-main__*"], fs: { workspaceOnly: true } }, "pack tools replace");
assert.deepEqual(e.main.subagents, { allowAgents: ["engineering"] }, "pack subagents replace; per-persona model is not copied");
assert.deepEqual(e.engineering, { name: "Engineering", tools: { allow: ["read"] } }, "pack entry added whole");
assert.deepEqual(e.ops, { name: "Ops", tools: { allow: ["exec"] } }, "entry the pack does not declare left alone");
JS
cp "$work/overlay/agents.local.json5" "$work/first"
log=$(run)
echo "$log" | grep -q 'persona policy: keep' || fail "second boot keeps the file ($log)"
cmp -s "$work/first" "$work/overlay/agents.local.json5" || fail "second boot rewrote an unchanged overlay"
rm -f "$work/pack-agents.json5"
run | grep -q 'nothing to refresh' || fail "a pack without an agents seed is a no-op"
rm -rf "$work" "$out"
pass
