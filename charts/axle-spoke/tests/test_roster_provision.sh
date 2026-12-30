#!/usr/bin/env bash
# Core agent roster provisioning (pack.roster): compose-config writes each declared
# roster agent with its role, tools, skills, and model into overlay/agents.local.json5
# and creates workspace/<id>/ with no human step, without clobbering Control API-patched
# name/description/identity or bypassing seatModelOverrides / the coding-model standard.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v node >/dev/null || { echo "SKIP: node not installed"; exit 0; }
out=$(mktemp)
out_default=$(mktemp)
out_override=$(mktemp)
out_a2a=$(mktemp)
out_reg_a2a=$(mktemp)
work=$(mktemp -d)
trap 'rm -rf "$out" "$out_default" "$out_override" "$out_a2a" "$out_reg_a2a" "$work"' EXIT

render > "$out_default"
assert_not_grep 'BEGIN roster-provision' "$out_default" "off by default"
assert_not_grep 'roster_ids' "$out_default" "roster workspace targets off by default"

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

# 6. Whole-entrypoint behavioral coverage: invoke the rendered compose-config initContainer
#    command + args as a whole with controlled inputs (no fragment/marker/indentation slicing).
#    Covers:
#    - default render (no pack.roster / no agents): empty overlay, no extra workspaces
#    - pack.roster full boot: agents.local.json5 + workspace/<id>/memory + ENVIRONMENT.md +
#      blocker-loop.settings.json + coding-model standard + Control API edit preservation
#    - pack.refreshPersonaPolicy + pack.seatModelOverrides + pack.roster full boot precedence
#    - agent-to-agent.local.json5 floor NOT broadened by pack.roster or hub-registration agents
#    - hub-registration.yaml fed before values.yaml (ApplicationSet production order)
render \
  --set gateway.agents.agentToAgent.enabled=true \
  --set 'gateway.agents.agentToAgent.allow[0]=main' \
  --set-json "pack.roster=$roster_json" > "$out_a2a"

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
render -f "$work/reg-with-agents.yaml" -f "$work/spoke-values.yaml" \
  --set tenant.slug=example --set tenant.profile=standard \
  --set gateway.agents.agentToAgent.enabled=true \
  --set 'gateway.agents.agentToAgent.allow[0]=main' > "$out_reg_a2a"
render -f "$work/reg-with-agents.yaml" -f "$work/spoke-values.yaml" \
  --set tenant.slug=example --set tenant.profile=standard \
  --set-json "pack.roster=$roster_json" > "$work/reg-match.yaml"

python3 - "$out_default" "$out" "$out_override" "$out_a2a" "$work/base.yaml" "$work/reg-agents.yaml" "$out_reg_a2a" "$work/reg-match.yaml" "$work" "${REPO_DIR}" <<'PY'
import json, os, subprocess, sys, yaml

(
    default_manifest,
    roster_manifest,
    override_manifest,
    a2a_manifest,
    base_manifest,
    reg_agents_manifest,
    reg_a2a_manifest,
    reg_match_manifest,
    work,
    repo_dir,
) = sys.argv[1:11]

oc_root = os.path.join(work, "oc")
json5_js = os.path.join(repo_dir, "services", "sidecar", "src", "json5.js")

def read_json5(path):
    res = subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            f"import {{ readFileSync }} from 'node:fs'; import {{ parseJson5 }} from {json.dumps(json5_js)}; "
            "process.stdout.write(JSON.stringify(parseJson5(readFileSync(process.argv[1], 'utf8'))));",
            path,
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(res.stdout)

def run_compose_config(manifest_path, run_name, *, pack_agents=None, env_template="# ENV\n{TENANT_NAME} ({TENANT_SLUG})\n"):
    docs = [d for d in yaml.safe_load_all(open(manifest_path)) if d]
    base_cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")
    dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
    init = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")

    run_dir = os.path.join(work, run_name)
    state_dir = os.path.join(run_dir, "state")
    overlay_dir = os.path.join(state_dir, "overlay")
    base_dir = os.path.join(run_dir, "base")
    pack_dir = os.path.join(run_dir, "pack")
    home_cache = os.path.join(run_dir, "home-cache")
    chroma_dir = os.path.join(run_dir, "chroma")
    for d in (state_dir, overlay_dir, base_dir, os.path.join(pack_dir, "defaults"), home_cache, chroma_dir):
        os.makedirs(d, exist_ok=True)

    open(os.path.join(base_dir, "openclaw.json"), "w", encoding="utf-8").write(
        base_cm["data"]["openclaw.json"].replace("/home/node/.openclaw/overlay", overlay_dir)
    )
    if "agent-to-agent.floor.json" in base_cm["data"]:
        open(os.path.join(base_dir, "agent-to-agent.floor.json"), "w", encoding="utf-8").write(
            base_cm["data"]["agent-to-agent.floor.json"]
        )
    if pack_agents is not None:
        open(os.path.join(pack_dir, "defaults", "agents.local.json5"), "w", encoding="utf-8").write(
            json.dumps(pack_agents, indent=2) + "\n"
        )
    if env_template is not None:
        os.makedirs(os.path.join(pack_dir, "templates"), exist_ok=True)
        open(os.path.join(pack_dir, "templates", "ENVIRONMENT.md"), "w", encoding="utf-8").write(env_template)

    env = os.environ.copy()
    env.update({
        "AXLE_BASE_DIR": base_dir,
        "AXLE_PACK_DIR": pack_dir,
        "AXLE_STATE_DIR": state_dir,
        "AXLE_OVERLAY_DIR": overlay_dir,
        "AXLE_HOME_CACHE": home_cache,
        "AXLE_CHROMA_CACHE": chroma_dir,
        "OPENCLAW_ROOT": oc_root,
    })
    res = subprocess.run(init["command"] + init["args"], env=env, capture_output=True, text=True)
    assert res.returncode == 0, f"compose-config ({run_name}) exited {res.returncode}\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}"
    return state_dir, overlay_dir, res.stdout

# A. Default render (no pack.roster, no registration agents): empty overlay, no extra workspaces.
s_def, o_def, _ = run_compose_config(default_manifest, "e2e-default")
assert read_json5(os.path.join(o_def, "agents.local.json5")) == {"entries": {}}
assert not os.path.exists(os.path.join(s_def, "workspace", "main"))
assert json.load(open(os.path.join(o_def, "agent-to-agent.local.json5"))) == {"enabled": False}

# B. pack.roster full boot: provisions overlay + workspaces + ENVIRONMENT.md + blocker-loop +
#    coding-model standard + artifact handoff, and preserves Control API edits across reboot.
s_ros, o_ros, log_ros = run_compose_config(roster_manifest, "e2e-pack-roster")
assert "engineering.model skipped" in log_ros, log_ros
live = read_json5(os.path.join(o_ros, "agents.local.json5"))
entries = live["entries"]
assert set(entries) == {"main", "reviewer", "engineering"}, entries
assert entries["main"]["name"] == "Assistant" and entries["main"]["description"] == "Assistant"
assert entries["main"]["tools"]["allow"] == ["read", "write", "artifact_publish", "artifact_office_package"], entries["main"]["tools"]
assert entries["main"]["tools"]["fs"] == {"workspaceOnly": True}
assert entries["main"]["model"] == "litellm/default"
assert entries["main"]["skills"] == ["docs"]
assert entries["reviewer"]["tools"]["allow"] == ["read", "artifact_publish", "artifact_office_package"], entries["reviewer"]["tools"]
assert entries["reviewer"]["tools"]["deny"] == ["exec"]
assert entries["reviewer"]["model"] == {"primary": "litellm/gemini-2.5-pro", "fallbacks": ["litellm/default"]}
assert entries["engineering"]["model"] == "litellm/default", entries["engineering"]
for aid in ("main", "reviewer", "engineering"):
    ws = os.path.join(s_ros, "workspace", aid)
    assert os.path.isdir(os.path.join(ws, "memory")), f"workspace/{aid}/memory missing"
    assert os.path.isfile(os.path.join(ws, "ENVIRONMENT.md")), f"workspace/{aid}/ENVIRONMENT.md missing"
    assert os.path.isfile(os.path.join(ws, "blocker-loop.settings.json")), f"workspace/{aid}/blocker-loop.settings.json missing"

# Patch name/description/identity like Control API, then re-run the entire compose-config entrypoint.
live["entries"]["main"]["name"] = "Custom Chief"
live["entries"]["main"]["description"] = "Patched by Control API"
live["entries"]["main"]["identity"] = {"emoji": "compass"}
open(os.path.join(o_ros, "agents.local.json5"), "w", encoding="utf-8").write(json.dumps(live, indent=2) + "\n")
run_compose_config(roster_manifest, "e2e-pack-roster")
after_reboot = read_json5(os.path.join(o_ros, "agents.local.json5"))
assert after_reboot["entries"]["main"]["name"] == "Custom Chief", after_reboot["entries"]["main"]
assert after_reboot["entries"]["main"]["description"] == "Patched by Control API", after_reboot["entries"]["main"]
assert after_reboot["entries"]["main"]["identity"] == {"emoji": "compass"}, after_reboot["entries"]["main"]
assert after_reboot["entries"]["engineering"]["model"] == "litellm/default"
# Repeat boot is stable (same overlay state).
snap_before = open(os.path.join(o_ros, "agents.local.json5"), encoding="utf-8").read()
run_compose_config(roster_manifest, "e2e-pack-roster")
assert open(os.path.join(o_ros, "agents.local.json5"), encoding="utf-8").read() == snap_before

# C. pack.refreshPersonaPolicy + pack.seatModelOverrides wins over pack.roster.model through full boot.
s_ovr, o_ovr, log_ovr = run_compose_config(
    override_manifest,
    "e2e-override",
    pack_agents={
        "entries": {
            "reviewer": {
                "name": "Lead Reviewer",
                "description": "Keeps override model",
                "model": "litellm/pack-reviewer",
            }
        }
    },
)
assert "reviewer.model skipped" in log_ovr, log_ovr
ovr_entries = read_json5(os.path.join(o_ovr, "agents.local.json5"))["entries"]
assert ovr_entries["reviewer"]["model"] == "litellm/pinned-reviewer", ovr_entries["reviewer"]
assert ovr_entries["reviewer"]["name"] == "Lead Reviewer", ovr_entries["reviewer"]
assert ovr_entries["reviewer"]["description"] == "Keeps override model", ovr_entries["reviewer"]
assert ovr_entries["engineering"]["model"] == "litellm/default", ovr_entries["engineering"]

# D. pack.roster and hub-registration agents must NOT broaden agent-to-agent.local.json5 allow list.
for label, manifest in (("e2e-a2a-pack", a2a_manifest), ("e2e-a2a-reg", reg_a2a_manifest)):
    _, o_a2a, _ = run_compose_config(manifest, label)
    a2a_doc = json.load(open(os.path.join(o_a2a, "agent-to-agent.local.json5")))
    assert a2a_doc == {"enabled": True, "allow": ["main"]}, f"{label}: agent-to-agent allow was broadened: {a2a_doc}"
    a2a_entries = read_json5(os.path.join(o_a2a, "agents.local.json5"))["entries"]
    assert set(a2a_entries) == {"main", "reviewer", "engineering"}, a2a_entries
print("agent-to-agent allow floor preserved ok")

# E. hub-registration.yaml fed before values.yaml (ApplicationSet production order):
#    openclaw-base and gateway-env stay identical to baseline; whole compose-config boot
#    provisions declared agents, workspaces, and values.yaml-owned ENVIRONMENT.md.
base_docs = [d for d in yaml.safe_load_all(open(base_manifest)) if d]
reg_docs = [d for d in yaml.safe_load_all(open(reg_agents_manifest)) if d]
base_oc = next(d for d in base_docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")
reg_oc = next(d for d in reg_docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")
assert reg_oc == base_oc, "hub-registration.yaml changed openclaw-base ConfigMap"
base_env = next(d for d in base_docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "gateway-env")
reg_env = next(d for d in reg_docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "gateway-env")
assert reg_env == base_env, "hub-registration.yaml changed gateway-env ConfigMap"

s_reg, o_reg, _ = run_compose_config(reg_agents_manifest, "e2e-reg-agents")
reg_entries = read_json5(os.path.join(o_reg, "agents.local.json5"))["entries"]
assert set(reg_entries) == {"main", "reviewer", "engineering"}, reg_entries
assert reg_entries["reviewer"]["tools"]["allow"] == ["read", "artifact_publish", "artifact_office_package"]
assert reg_entries["reviewer"]["tools"]["deny"] == ["exec"]
assert reg_entries["reviewer"]["model"] == {"primary": "litellm/gemini-2.5-pro", "fallbacks": ["litellm/default"]}
assert reg_entries["engineering"]["model"] == "litellm/default"
assert json.load(open(os.path.join(o_reg, "agent-to-agent.local.json5"))) == {"enabled": False}
for aid in ("main", "reviewer", "engineering"):
    ws = os.path.join(s_reg, "workspace", aid)
    assert os.path.isdir(os.path.join(ws, "memory")), f"workspace/{aid}/memory missing"
    env_md = open(os.path.join(ws, "ENVIRONMENT.md"), encoding="utf-8").read()
    assert "Example Spoke (example)" in env_md, env_md
    assert "Registration Display Name" not in env_md, env_md
    assert os.path.isfile(os.path.join(ws, "blocker-loop.settings.json"))

# Identical explicit pack.roster (different map key order) produces the same provisioned roster.
_, o_match, _ = run_compose_config(reg_match_manifest, "e2e-reg-match")
assert read_json5(os.path.join(o_match, "agents.local.json5")) == read_json5(os.path.join(o_reg, "agents.local.json5"))
print("hub-registration.yaml -> whole compose-config entrypoint ok")
PY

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
