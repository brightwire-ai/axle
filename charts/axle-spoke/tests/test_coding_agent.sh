#!/usr/bin/env bash
# Hub coding turns use a roster agent whose built-in tools are denied.
# Spokes do not render it. main's tools and the base openclaw.json stay put.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v node >/dev/null || { echo "SKIP: node not installed"; exit 0; }
out=$(mktemp)
work=$(mktemp -d)
hub=(--set tenant.slug=hub --set hub.enabled=true --set tenant.gsaEmail=hub-gateway@example-project.iam.gserviceaccount.com
     --set secrets.cluster.name=axle --set secrets.cluster.location=us-central1 --set secrets.cluster.projectId=example-project
     --set sidecar.identity.workloadPool=example-project.svc.id.goog)

render > "$out"
assert_not_grep 'coding agent:' "$out" "a spoke does not render the coder agent"

render "${hub[@]}" > "$out"
assert_grep 'coding agent:' "$out" "hub compose-config writes the coder agent"
assert_grep 'CODER_WORKSPACE="/home/node/.openclaw/coder-workspace"' "$out" "coder workspace is outside the persona workspace tree"
assert_grep 'chmodSync\(workspace, 0o750\)' "$out" "init chmods the coder workspace every boot"
# Gateway smoke, not executed here: a coding turn to openclaw/coder calls
# ensureAgentWorkspace, which mkdir's this path. Control API does not create it.
# Without the subPath mount the gateway's read-only /home/node/.openclaw makes
# that mkdir ENOENT, and openai-compat answers HTTP 500 "internal error".
# Sessions and agentDir are <state>/runtime/agents/<id>/{sessions,agent} on the
# writable runtime subPath (OpenClaw creates them). Memory search is off.
python3 - "$out" "$work/base.json" "$work/coding.mjs" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
base = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")
open(sys.argv[2], "w").write(base["data"]["openclaw.json"])
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
script = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")["args"][0]
marker = "coding agent: id must be a non-main"
at = script.index(marker)
start = script.rfind("node --input-type=module - <<'JS'\n", 0, at) + len("node --input-type=module - <<'JS'\n")
end = script.index("\nJS\n", start)
open(sys.argv[3], "w").write(script[start:end] + "\n")
text = script[start:end]
for needle in ('deny: ["*"]', 'contextInjection: "never"', 'skills: []', 'enabled: false', 'allowAgents: []', 'mode: "deny"'):
    if needle not in text:
        sys.exit(f"coding agent script missing {needle}")
if "bindings.local" in text:
    sys.exit("coding agent script must not write channel bindings")
if "chmodSync(workspace, 0o750)" not in text:
    sys.exit("coding agent script must chmod the workspace")
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
gw = next(c for c in dep["spec"]["template"]["spec"]["containers"] if c["name"] == "gateway")
mounts = [m for m in gw["volumeMounts"] if m.get("subPath") == "coder-workspace"]
if len(mounts) != 1:
    sys.exit(f"gateway must mount the coder workspace once, got {mounts}")
mount = mounts[0]
if mount["name"] != "state" or mount["mountPath"] != "/home/node/.openclaw/coder-workspace" or mount.get("readOnly") is True:
    sys.exit(f"coder workspace mount is wrong: {mount}")
cc = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")
if not any(m.get("mountPath") == "/home/node/.openclaw" and "subPath" not in m for m in cc["volumeMounts"]):
    sys.exit("compose-config must keep the PVC root mount so mkdir lands on the volume")
print("gateway mounts coder-workspace")
PY

python3 - "$work/base.json" <<'PY'
import json, sys
cfg = json.load(open(sys.argv[1]))
assert cfg["tools"]["deny"] == ["exec", "process", "openclaw", "gateway"], cfg["tools"].get("deny")
agents = cfg["agents"]
assert "entries" not in agents or "coder" not in (agents.get("entries") or {}), "base config must not own the coder entry"
assert "coder" not in json.dumps(cfg), "base openclaw.json must not mention coder"
print("base openclaw.json tools.deny unchanged")
PY

render > "$work/spoke.yaml"
python3 - "$work/spoke.yaml" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
spec = dep["spec"]["template"]["spec"]
mounts = [m for c in spec["containers"] + spec["initContainers"] for m in c.get("volumeMounts", []) if m.get("subPath") == "coder-workspace" or str(m.get("mountPath", "")).endswith("/coder-workspace")]
assert not mounts, mounts
print("spoke does not mount coder-workspace")
PY
python3 - "$work/spoke.yaml" "$work/base.json" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
spoke = json.loads(next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")["data"]["openclaw.json"])
hub = json.load(open(sys.argv[2]))
assert spoke["tools"]["deny"] == hub["tools"]["deny"] == ["exec", "process", "openclaw", "gateway"]
assert spoke["agents"]["defaults"] == hub["agents"]["defaults"], "hub coding agent must not change agents.defaults"
print("spoke and hub base tools and defaults match")
PY

render "${hub[@]}" --set gateway.codingAgent.enabled=false > "$work/off.yaml"
assert_not_grep 'coding agent:' "$work/off.yaml" "codingAgent.enabled false renders nothing"
assert_not_grep 'coder-workspace' "$work/off.yaml" "codingAgent.enabled false does not mount or mkdir the workspace"
if render "${hub[@]}" --set gateway.codingAgent.id=main >/dev/null 2>"$work/err"; then
  fail "codingAgent.id=main must fail the render"
fi
grep -q 'must be a non-main' "$work/err" || fail "id=main refusal must name the rule: $(cat "$work/err")"

mkdir -p "$work/oc/node_modules/json5" "$work/overlay" "$work/state"
echo '{"name":"openclaw"}' > "$work/oc/package.json"
echo '{"name":"json5","main":"index.mjs"}' > "$work/oc/node_modules/json5/package.json"
echo "import { parseJson5 } from '${REPO_DIR}/services/sidecar/src/json5.js'; export default { parse: parseJson5 };" \
  > "$work/oc/node_modules/json5/index.mjs"
cat > "$work/overlay/agents.local.json5" <<'J5'
// Tenant-owned overlay
{
  entries: {
    main: {
      name: "Chief",
      model: { primary: "xai/grok-4.7", fallbacks: ["openai/gpt-5.6-sol"] },
      skills: ["hub-delegation-router"],
      tools: { allow: ["read", "message", "memory_search"], deny: ["exec"] },
      subagents: { allowAgents: ["engineering", "reviewer"] },
    },
    engineering: { name: "Engineering", model: "litellm/default", tools: { allow: ["read", "write"] } },
  },
}
J5
main_before=$(node --input-type=module - "$work/overlay/agents.local.json5" <<JS
import { readFileSync } from "node:fs";
import { parseJson5 } from "${REPO_DIR}/services/sidecar/src/json5.js";
process.stdout.write(JSON.stringify(parseJson5(readFileSync(process.argv[2], "utf8")).entries.main));
JS
)
echo '[{"agentId":"main","match":{"channel":"mattermost"}}]' > "$work/overlay/bindings.local.json5"
bindings_before=$(cat "$work/overlay/bindings.local.json5")
run() {
  OPENCLAW_ROOT="$work/oc" CODER_WORKSPACE="$work/state/coder-workspace" OVERLAY="$work/overlay" \
    node --input-type=module - < "$work/coding.mjs"
}
log=$(run)
echo "$log" | grep -q 'coding agent: coder built-in tools denied' || fail "coder entry not written ($log)"
node --input-type=module - "$work/overlay/agents.local.json5" "$main_before" "$work/state/coder-workspace" <<JS
import { readFileSync, readdirSync, statSync } from "node:fs";
import assert from "node:assert/strict";
import { parseJson5 } from "${REPO_DIR}/services/sidecar/src/json5.js";
const doc = parseJson5(readFileSync(process.argv[2], "utf8"));
assert.deepEqual(doc.entries.main, JSON.parse(process.argv[3]), "main entry changed");
assert.deepEqual(doc.entries.engineering.tools, { allow: ["read", "write"] }, "engineering tools changed");
const coder = doc.entries.coder;
assert.equal(coder.workspace, process.argv[4]);
assert.ok(!coder.workspace.includes("/workspace/"), "workspace must not sit in the persona tree");
assert.deepEqual(coder.model, { primary: "xai/grok-4.7", fallbacks: ["openai/gpt-5.6-sol"] });
assert.deepEqual(coder.skills, []);
assert.equal(coder.contextInjection, "never");
assert.deepEqual(coder.memory, { search: { enabled: false } });
assert.equal(coder.tools.allow, undefined, "an allow list would filter client tools");
assert.deepEqual(coder.tools.deny, ["*"]);
assert.equal(coder.tools.codeMode, false);
assert.equal(coder.tools.swarm, false);
assert.deepEqual(coder.tools.elevated, { enabled: false });
assert.deepEqual(coder.tools.exec, { mode: "deny" });
assert.deepEqual(coder.tools.fs, { workspaceOnly: true });
assert.deepEqual(coder.subagents, { allowAgents: [] });
const st = statSync(process.argv[4]);
assert.equal(st.isDirectory(), true);
assert.equal(st.mode & 0o777, 0o750, "workspace mode");
assert.deepEqual(readdirSync(process.argv[4]), [], "workspace must stay empty of persona files");
JS
[ "$(cat "$work/overlay/bindings.local.json5")" = "$bindings_before" ] || fail "bindings.local.json5 changed"
log=$(run)
echo "$log" | grep -q 'coding agent: keep' || fail "second boot rewrote an unchanged coder entry ($log)"
main_after=$(node --input-type=module - "$work/overlay/agents.local.json5" <<JS
import { readFileSync } from "node:fs";
import { parseJson5 } from "${REPO_DIR}/services/sidecar/src/json5.js";
process.stdout.write(JSON.stringify(parseJson5(readFileSync(process.argv[2], "utf8")).entries.main));
JS
)
[ "$main_before" = "$main_after" ] || fail "second boot changed main"
pass
