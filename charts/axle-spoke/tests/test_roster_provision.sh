#!/usr/bin/env bash
# Core agent roster provisioning (pack.roster): compose-config writes each declared
# roster agent with its role, tools, skills, and model into overlay/agents.local.json5
# and creates workspace/<id>/ with no human step, without clobbering Control API-patched
# name/description/identity or bypassing seatModelOverrides / the coding-model standard.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v node >/dev/null || { echo "SKIP: node not installed"; exit 0; }
out=$(mktemp)
out_override=$(mktemp)
out_a2a=$(mktemp)
work=$(mktemp -d)
trap 'rm -rf "$out" "$out_override" "$out_a2a" "$work"' EXIT

render > "$out"
assert_not_grep 'BEGIN roster-provision' "$out" "off by default"
assert_not_grep 'roster_ids' "$out" "agent-to-agent roster snippet off by default"

roster_json='[{"id":"main","role":"Assistant","tools":["read","write"],"model":"litellm/default","skills":["docs"]},{"id":"reviewer","role":"Reviewer","tools":{"allow":["read"],"deny":["exec"]},"model":{"primary":"litellm/gemini-2.5-pro","fallbacks":["litellm/default"]}},{"id":"engineering","role":"Engineering","tools":["read","write"],"model":"litellm/claude-opus-5-high"}]'
render --set-json "pack.roster=$roster_json" > "$out"
assert_grep 'BEGIN roster-provision' "$out" "enabled when pack.roster is non-empty"

# Duplicate ids in pack.roster must fail render.
if render --set-json 'pack.roster=[{"id":"main","role":"A"},{"id":"main","role":"B"}]' >"$work/dup.out" 2>"$work/dup.err"; then
  fail "duplicate pack.roster id must fail render"
fi
grep -q 'duplicate id main' "$work/dup.err" || fail "unexpected dup error: $(cat "$work/dup.err")"

# Render with seatModelOverrides + refreshPersonaPolicy to verify override precedence.
render \
  --set pack.refreshPersonaPolicy=true \
  --set pack.seatModelOverrides.reviewer=litellm/pinned-reviewer \
  --set-json "pack.roster=$roster_json" > "$out_override"

mkdir -p "$work/oc/node_modules/json5"
echo '{"name":"openclaw"}' > "$work/oc/package.json"
echo '{"name":"json5","main":"index.mjs"}' > "$work/oc/node_modules/json5/package.json"
echo "import { parseJson5 } from '${REPO_DIR}/services/sidecar/src/json5.js'; export default { parse: parseJson5 };" \
  > "$work/oc/node_modules/json5/index.mjs"

python3 - "$out" "$out_override" "$work" <<'PY'
import json, os, subprocess, sys

def extract_block(path, begin, end_marker):
    text = open(path).read()
    start = text.index(begin)
    end = text.index(end_marker, start)
    block = text[start:end]
    js_start = block.index("node --input-type=module - <<'JS'")
    js_body_start = block.index("\n", js_start) + 1
    js_end = block.index("\n              JS", js_body_start)
    js_lines = [line[14:] if line.startswith("              ") else line for line in block[js_body_start:js_end].splitlines()]
    return "\n".join(js_lines) + "\n"

def extract_model_standard(path):
    text = open(path).read()
    start = text.index("model standard: no overlay roster")
    marker = "node --input-type=module - <<'JS'\n"
    at = text.rfind(marker, 0, start)
    assert at >= 0, "model standard script not found"
    body_start = at + len(marker)
    body_end = text.index("\n              JS", body_start)
    js_lines = [line[14:] if line.startswith("              ") else line for line in text[body_start:body_end].splitlines()]
    return "\n".join(js_lines) + "\n"

roster_js = extract_block(sys.argv[1], "# BEGIN roster-provision", "# END roster-provision")
override_js = extract_block(sys.argv[2], "# BEGIN roster-provision", "# END roster-provision")
standard_js = extract_model_standard(sys.argv[1])
work = sys.argv[3]

def run_js(code, overlay, state):
    env = os.environ.copy()
    env["OVERLAY"] = overlay
    env["STATE"] = state
    env["AXLE_CODING_AGENTS"] = "engineering"
    env["AXLE_CODING_MODEL"] = "litellm/default"
    env["OPENCLAW_ROOT"] = os.path.join(work, "oc")
    res = subprocess.run(["node", "--input-type=module", "-e", code], env=env, capture_output=True, text=True)
    assert res.returncode == 0, (res.returncode, res.stdout, res.stderr)
    return res.stdout

# 1. Fresh overlay provisions all roster entries without giving engineering the pack model.
state1 = os.path.join(work, "state1")
overlay1 = os.path.join(state1, "overlay")
os.makedirs(overlay1, exist_ok=True)
open(os.path.join(overlay1, "agents.local.json5"), "w").write('{ "entries": {} }\n')

log1 = run_js(roster_js, overlay1, state1)
assert "engineering.model skipped" in log1, log1
live = json.load(open(os.path.join(overlay1, "agents.local.json5")))
entries = live["entries"]
assert entries["main"]["name"] == "Assistant", entries["main"]
assert entries["main"]["description"] == "Assistant", entries["main"]
assert entries["main"]["tools"]["allow"] == ["read", "write"], entries["main"]["tools"]
assert entries["main"]["tools"]["fs"] == {"workspaceOnly": True}, entries["main"]["tools"]
assert entries["main"]["model"] == "litellm/default", entries["main"]["model"]
assert entries["main"]["skills"] == ["docs"], entries["main"]
assert entries["reviewer"]["name"] == "Reviewer", entries["reviewer"]
assert entries["reviewer"]["tools"]["allow"] == ["read"], entries["reviewer"]["tools"]
assert entries["reviewer"]["tools"]["deny"] == ["exec"], entries["reviewer"]["tools"]
assert entries["reviewer"]["model"] == {"primary": "litellm/gemini-2.5-pro", "fallbacks": ["litellm/default"]}, entries["reviewer"]["model"]
assert "model" not in entries["engineering"], entries["engineering"]
assert os.path.isdir(os.path.join(state1, "workspace", "main")), "workspace/main created"
assert os.path.isdir(os.path.join(state1, "workspace", "main", "memory")), "workspace/main/memory created"
assert os.path.isdir(os.path.join(state1, "workspace", "reviewer")), "workspace/reviewer created"
assert os.path.isdir(os.path.join(state1, "workspace", "reviewer", "memory")), "workspace/reviewer/memory created"
assert os.path.isdir(os.path.join(state1, "workspace", "engineering")), "workspace/engineering created"
assert os.path.isdir(os.path.join(state1, "workspace", "engineering", "memory")), "workspace/engineering/memory created"

# 2. Running the coding-model standard right after pins engineering to gateway.models.coding.
run_js(standard_js, overlay1, state1)
live = json.load(open(os.path.join(overlay1, "agents.local.json5")))
assert live["entries"]["engineering"]["model"] == "litellm/default", live["entries"]["engineering"]

# 3. Second boot with no changes is a no-op.
log2 = run_js(roster_js, overlay1, state1)
assert "roster provision: keep" in log2, log2

# 4. Control API-patched name/description/identity are preserved across boots.
live["entries"]["main"]["name"] = "Custom Chief"
live["entries"]["main"]["description"] = "Patched by Control API"
live["entries"]["main"]["identity"] = {"emoji": "compass"}
open(os.path.join(overlay1, "agents.local.json5"), "w").write(json.dumps(live, indent=2) + "\n")
log3 = run_js(roster_js, overlay1, state1)
assert "roster provision: keep" in log3, log3
after = json.load(open(os.path.join(overlay1, "agents.local.json5")))
assert after["entries"]["main"]["name"] == "Custom Chief", after["entries"]["main"]
assert after["entries"]["main"]["description"] == "Patched by Control API", after["entries"]["main"]
assert after["entries"]["main"]["identity"] == {"emoji": "compass"}, after["entries"]["main"]

# 5. seatModelOverrides wins over pack.roster.model for the overridden seat.
state2 = os.path.join(work, "state2")
overlay2 = os.path.join(state2, "overlay")
os.makedirs(overlay2, exist_ok=True)
open(os.path.join(overlay2, "agents.local.json5"), "w").write(json.dumps({
    "entries": {
        "reviewer": {
            "name": "Lead Reviewer",
            "description": "Keeps override model",
            "model": "litellm/pinned-reviewer",
        }
    }
}, indent=2) + "\n")
log4 = run_js(override_js, overlay2, state2)
assert "reviewer.model skipped" in log4, log4
over = json.load(open(os.path.join(overlay2, "agents.local.json5")))
assert over["entries"]["reviewer"]["model"] == "litellm/pinned-reviewer", over["entries"]["reviewer"]
assert over["entries"]["reviewer"]["name"] == "Lead Reviewer", over["entries"]["reviewer"]
assert over["entries"]["reviewer"]["description"] == "Keeps override model", over["entries"]["reviewer"]

print("roster provision ok")
PY

# 6. pack.roster ids are unioned into agent-to-agent.local.json5 when enabled with a non-empty allow list.
render \
  --set gateway.agents.agentToAgent.enabled=true \
  --set 'gateway.agents.agentToAgent.allow[0]=main' \
  --set-json "pack.roster=$roster_json" > "$out_a2a"
assert_grep 'roster_ids =' "$out_a2a" "agent-to-agent includes pack.roster ids"
python3 - "$out_a2a" "$work" <<'PY'
import json, os, subprocess, sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
base_cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")
dep = next(d for d in docs if d["kind"] == "Deployment")
init = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")
script = init["args"][-1]
start = script.index("floor_path =")
lines = script[start:].splitlines()
keep = []
for line in lines:
    keep.append(line)
    if line.startswith('print("agent-to-agent"'):
        break
py_code = "import json, os\noverlay = os.environ['OVERLAY']\n" + "\n".join(keep) + "\n"

work = sys.argv[2]
overlay = os.path.join(work, "a2a-overlay")
base_dir = os.path.join(work, "a2a-base")
os.makedirs(overlay, exist_ok=True)
os.makedirs(base_dir, exist_ok=True)
floor_file = os.path.join(base_dir, "agent-to-agent.floor.json")
open(floor_file, "w").write(base_cm["data"]["agent-to-agent.floor.json"])
py_code = py_code.replace("/axle/base/agent-to-agent.floor.json", floor_file)

env = os.environ.copy()
env["OVERLAY"] = overlay
res = subprocess.run(["python3", "-c", py_code], env=env, capture_output=True, text=True)
assert res.returncode == 0, (res.returncode, res.stdout, res.stderr)
doc = json.load(open(os.path.join(overlay, "agent-to-agent.local.json5")))
assert doc["enabled"] is True, doc
assert doc["allow"] == ["engineering", "main", "reviewer"], doc
print("agent-to-agent roster union ok")
PY

echo "PASS: test_roster_provision.sh"
