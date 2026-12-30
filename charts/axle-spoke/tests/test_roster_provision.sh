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
assert_not_grep 'roster_ids' "$out" "roster workspace targets off by default"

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

# 6. pack.roster / registration agents must NOT broaden agent-to-agent.local.json5 allow list.
render \
  --set gateway.agents.agentToAgent.enabled=true \
  --set 'gateway.agents.agentToAgent.allow[0]=main' \
  --set-json "pack.roster=$roster_json" > "$out_a2a"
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
assert doc["allow"] == ["main"], f"agent-to-agent allow was broadened unexpectedly: {doc}"
print("agent-to-agent allow floor preserved ok")
PY

# 7. hub-registration.yaml fed before values.yaml (the ApplicationSet/spokes production order):
#    - without agents: byte-for-byte identical render (no identity/gateway/pack/profile override)
#    - with agents and omitted pack.roster: automatically provisions declared core roster
#    - with matching explicit pack.roster (even different key order): succeeds
#    - with conflicting explicit pack.roster (different entry or explicit []): fails closed
#    - with invalid registration fields (business server, custom policySet, empty agents, unknown realm key): fails closed
cat > "$work/spoke-values.yaml" <<'YAML'
slug: example
profile: standard
tenant:
  hostname: example.spokes.example.com
  displayName: Example Spoke
  gsaEmail: spoke-example@example-project.iam.gserviceaccount.com
pack:
  name: spoke-base
  version: 1.2.3
  image: registry.example.com/axle/packs/spoke-base@sha256:0000000000000000000000000000000000000000000000000000000000000000
budgets:
  monthlyUsd: 250
egress:
  allowlistRef: default
YAML

cat > "$work/reg-no-agents.yaml" <<'YAML'
slug: example
displayName: Registration Display Name
profile: regulated
pack:
  name: spoke-base
  version: 0.1.0
gateway:
  policySet: default
  servers: [planka]
  personas: [main, reviewer]
  rateLimitPerMinute: 120
realm:
  displayName: Registration Realm
  clients:
    - clientId: pulse
      redirectUris: ["https://example-pulse.example.com/*"]
      webOrigins: ["https://example-pulse.example.com"]
  identityProviders:
    - alias: google
      providerId: google
      enabled: true
      trustEmail: true
      hostedDomain: example.com
  groupMembers:
    hub-admins: ["admin@example.com"]
contentRepos:
  - repo: example-org/example-content
    paths: ["wiki/**"]
    ops: ["fetch", "write"]
    wikiReviewer: reviewer
YAML

cat "$work/reg-no-agents.yaml" > "$work/reg-with-agents.yaml"
cat >> "$work/reg-with-agents.yaml" <<'YAML'
agents:
  - id: main
    role: Assistant
    tools: [read, write]
    model: litellm/default
    skills: [docs]
  - id: reviewer
    role: Reviewer
    tools:
      deny: [exec]
      allow: [read]
    model:
      fallbacks: [litellm/default]
      primary: litellm/gemini-2.5-pro
  - id: engineering
    role: Engineering
    tools: [read, write]
    model: litellm/claude-opus-5-high
YAML

render -f "$work/spoke-values.yaml" --set tenant.slug=example --set tenant.profile=standard > "$work/base.yaml"
render -f "$work/reg-no-agents.yaml" -f "$work/spoke-values.yaml" --set tenant.slug=example --set tenant.profile=standard > "$work/reg-none.yaml"
cmp -s "$work/base.yaml" "$work/reg-none.yaml" || {
  diff -u "$work/base.yaml" "$work/reg-none.yaml" | head -n 80 >&2
  fail "hub-registration.yaml without agents must preserve byte-identical render"
}

render -f "$work/reg-with-agents.yaml" -f "$work/spoke-values.yaml" --set tenant.slug=example --set tenant.profile=standard > "$work/reg-agents.yaml"
assert_grep 'BEGIN roster-provision' "$work/reg-agents.yaml" "hub-registration agents automatically activates roster-provision"
python3 - "$work/base.yaml" "$work/reg-agents.yaml" "$work" <<'PY'
import json, os, subprocess, sys, yaml

base_docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
reg_docs = [d for d in yaml.safe_load_all(open(sys.argv[2])) if d]
work = sys.argv[3]

# openclaw-base and gateway-env ConfigMaps must be unchanged (no gateway/identity/pack overrides).
base_oc = next(d for d in base_docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")
reg_oc = next(d for d in reg_docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")
assert reg_oc == base_oc, "hub-registration.yaml changed openclaw-base ConfigMap"
base_env = next(d for d in base_docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "gateway-env")
reg_env = next(d for d in reg_docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "gateway-env")
assert reg_env == base_env, "hub-registration.yaml changed gateway-env ConfigMap"

# Execute roster-provision from the hub-registration render and verify agents.local.json5 + workspaces.
text = open(sys.argv[2]).read()
start = text.index("# BEGIN roster-provision")
end = text.index("# END roster-provision", start)
block = text[start:end]
js_start = block.index("node --input-type=module - <<'JS'")
js_body_start = block.index("\n", js_start) + 1
js_end = block.index("\n              JS", js_body_start)
js_code = "\n".join(line[14:] if line.startswith("              ") else line for line in block[js_body_start:js_end].splitlines()) + "\n"

state = os.path.join(work, "state-reg")
overlay = os.path.join(state, "overlay")
os.makedirs(overlay, exist_ok=True)
open(os.path.join(overlay, "agents.local.json5"), "w").write('{ "entries": {} }\n')
env = os.environ.copy()
env["OVERLAY"] = overlay
env["STATE"] = state
env["AXLE_CODING_AGENTS"] = "engineering"
env["OPENCLAW_ROOT"] = os.path.join(work, "oc")
res = subprocess.run(["node", "--input-type=module", "-e", js_code], env=env, capture_output=True, text=True)
assert res.returncode == 0, (res.returncode, res.stdout, res.stderr)
live = json.load(open(os.path.join(overlay, "agents.local.json5")))
assert set(live["entries"]) == {"main", "reviewer", "engineering"}, live["entries"]
assert live["entries"]["reviewer"]["tools"]["allow"] == ["read"]
assert live["entries"]["reviewer"]["tools"]["deny"] == ["exec"]
assert os.path.isdir(os.path.join(state, "workspace", "main", "memory"))
assert os.path.isdir(os.path.join(state, "workspace", "reviewer", "memory"))
assert os.path.isdir(os.path.join(state, "workspace", "engineering", "memory"))
print("hub-registration.yaml -> roster-provision ok")
PY

# Identical explicit pack.roster (even with different map key order) succeeds.
render -f "$work/reg-with-agents.yaml" -f "$work/spoke-values.yaml" \
  --set tenant.slug=example --set tenant.profile=standard \
  --set-json "pack.roster=$roster_json" > "$work/reg-match.yaml"
assert_grep 'BEGIN roster-provision' "$work/reg-match.yaml" "matching pack.roster + registration agents succeeds"

# Conflicting explicit pack.roster must fail closed.
if render -f "$work/reg-with-agents.yaml" -f "$work/spoke-values.yaml" \
  --set tenant.slug=example --set tenant.profile=standard \
  --set-json 'pack.roster=[{"id":"main","role":"Conflicting"}]' >"$work/conf.out" 2>"$work/conf.err"; then
  fail "conflicting pack.roster and hub-registration agents must fail render"
fi
grep -q 'conflicts with hub-registration agents' "$work/conf.err" || fail "unexpected conflict error: $(cat "$work/conf.err")"

# Explicitly empty pack.roster: [] while registration declares agents must fail closed.
if render -f "$work/reg-with-agents.yaml" -f "$work/spoke-values.yaml" \
  --set tenant.slug=example --set tenant.profile=standard \
  --set-json 'pack.roster=[]' >"$work/conf-empty.out" 2>"$work/conf-empty.err"; then
  fail "explicitly empty pack.roster with hub-registration agents must fail render"
fi
grep -q 'conflicts with hub-registration agents' "$work/conf-empty.err" || fail "unexpected empty conflict error: $(cat "$work/conf-empty.err")"

# Duplicate ids in registration agents must fail closed.
cat > "$work/reg-dup.yaml" <<'YAML'
slug: example
agents:
  - id: main
    role: First
  - id: main
    role: Duplicate
YAML
if render -f "$work/reg-dup.yaml" -f "$work/spoke-values.yaml" \
  --set tenant.slug=example --set tenant.profile=standard >"$work/reg-dup.out" 2>"$work/reg-dup.err"; then
  fail "duplicate hub-registration agent id must fail render"
fi
grep -q 'duplicate id main' "$work/reg-dup.err" || fail "unexpected reg dup error: $(cat "$work/reg-dup.err")"

# Invalid registration fields (business server, custom policySet, empty agents, unknown realm key) must fail schema validation.
for bad_name in bad-server bad-policy empty-agents bad-realm; do
  case "$bad_name" in
    bad-server) printf 'slug: example\ngateway:\n  policySet: default\n  servers: [gmail]\n' > "$work/$bad_name.yaml" ;;
    bad-policy) printf 'slug: example\ngateway:\n  policySet: custom\n  servers: [planka]\n' > "$work/$bad_name.yaml" ;;
    empty-agents) printf 'slug: example\nagents: []\n' > "$work/$bad_name.yaml" ;;
    bad-realm) printf 'slug: example\nrealm:\n  unknownKey: true\n' > "$work/$bad_name.yaml" ;;
  esac
  if render -f "$work/$bad_name.yaml" -f "$work/spoke-values.yaml" \
    --set tenant.slug=example --set tenant.profile=standard >"$work/$bad_name.out" 2>"$work/$bad_name.err"; then
    fail "invalid registration ($bad_name) must fail schema validation"
  fi
done

echo "PASS: test_roster_provision.sh"
