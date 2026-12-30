#!/usr/bin/env bash
# Persona workspace seeding and the legacy MemPalace server (docs/runbooks/agent-memory.md).
# compose-config seeds defaults/personas/<id>/*.md into workspace/<id>/ with pack.placeholders
# filled, never overwriting; renders templates/ENVIRONMENT.md into every persona workspace (refreshed);
# gateway.memory.mempalace.legacy renders a read-only second server.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); cfg=$(mktemp)

render > "$out"
assert_grep 'seeded persona file' "$out" "compose-config carries the persona seeding step"
assert_grep 'placeholders = json.loads\("\{\}"\)' "$out" "empty placeholder map by default"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))
assert "mempalace" in c["mcp"]["servers"], "live palace server present"
assert "mempalace-legacy" not in c["mcp"]["servers"], "no legacy server by default"
print("default mcp servers ok")
PY

render --set pack.placeholders.HUB_OPERATOR=Acme --set 'pack.placeholders.TENANT_ROSTER=canary\, alpha' \
       --set gateway.memory.mempalace.legacy.enabled=true > "$out"
assert_grep 'HUB_OPERATOR' "$out" "placeholder map rendered into compose-config"
assert_grep 'Acme' "$out" "placeholder value rendered"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))
s = c["mcp"]["servers"]
leg = s["mempalace-legacy"]
assert leg["command"] == s["mempalace"]["command"]
assert leg["args"] == ["--palace", "/home/node/.openclaw/mempalace/palace-legacy", "--read-only"], leg["args"]
assert s["mempalace"]["args"] == ["--palace", "/home/node/.openclaw/mempalace/palace"], s["mempalace"]["args"]
assert leg["env"] == s["mempalace"]["env"], "legacy server shares HOME/config/model cache"
print("legacy palace server ok")
PY

# CLI path: the gateway container (and compose-config) mount an emptyDir at $HOME/.cache; gateway-env
# carries the MCP children's config dir and offline flags (chromadb's embedder ignores XDG_CACHE_HOME).
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
spec = dep["spec"]["template"]["spec"]
vols = {v["name"]: v for v in spec["volumes"]}
assert "emptyDir" in vols["home-cache"], vols.get("home-cache")
for name in ("gateway", "compose-config"):
    c = next(c for c in spec["containers"] + spec["initContainers"] if c["name"] == name)
    m = {m["mountPath"]: m["name"] for m in c["volumeMounts"]}
    assert m.get("/home/node/.cache") == "home-cache", (name, m)
env = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "gateway-env")["data"]
assert env["MEMPALACE_CONFIG_DIR"] == "/home/node/.openclaw/mempalace/config", env
assert env["HF_HUB_OFFLINE"] == "1" and env["ANONYMIZED_TELEMETRY"] == "False"
print("gateway home-cache + mempalace CLI env ok")
PY
render --set gateway.memory.mempalace.enabled=false > "$out"
assert_not_grep 'name: home-cache' "$out" "no home-cache volume without mempalace"
assert_not_grep 'MEMPALACE_CONFIG_DIR' "$out" "no mempalace env without mempalace"
render --set pack.placeholders.HUB_OPERATOR=Acme --set 'pack.placeholders.TENANT_ROSTER=canary\, alpha' \
       --set gateway.memory.mempalace.legacy.enabled=true > "$out"

# The seeding logic itself: run the compose-config script against a temp state tree twice.
python3 - "$out" <<'PY'
import json, os, re, subprocess, sys, tempfile, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
cc = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")
script = cc["args"][0]
body = script.split("<<'PY'\n", 1)[1].rsplit("\nPY", 1)[0]
tmp = tempfile.mkdtemp()
state, defaults = os.path.join(tmp, "state"), os.path.join(tmp, "pack", "defaults")
base = os.path.join(tmp, "base.json")
body = body.replace('"/axle/base/openclaw.json"', json.dumps(base)).replace('"/home/node/.openclaw"', json.dumps(state)) \
           .replace('"/home/node/.openclaw/overlay"', json.dumps(os.path.join(state, "overlay"))) \
           .replace('"/axle/pack/defaults"', json.dumps(defaults)) \
           .replace('"/opt/mempalace/home/.cache/chroma"', json.dumps(os.path.join(tmp, "chroma"))) \
           .replace('"/home/node/.cache"', json.dumps(os.path.join(tmp, "home-cache")))
os.makedirs(os.path.join(defaults, "personas", "main")); os.makedirs(os.path.join(state, "overlay"))
os.makedirs(os.path.join(tmp, "home-cache"))
cfgsrc = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")["data"]["openclaw.json"]
open(base, "w").write(cfgsrc.replace("/home/node/.openclaw/overlay", os.path.join(state, "overlay")))
open(os.path.join(defaults, "personas", "main", "SOUL.md"), "w").write("You serve {HUB_OPERATOR}; roster: {TENANT_ROSTER}; keep {UNKNOWN}.\n")
open(os.path.join(defaults, "personas", "main", "notes.txt"), "w").write("not seeded\n")
subprocess.run([sys.executable, "-c", body], check=True, stdout=subprocess.DEVNULL)
soul = os.path.join(state, "workspace", "main", "SOUL.md")
assert open(soul).read() == "You serve Acme; roster: canary, alpha; keep {UNKNOWN}.\n", open(soul).read()
assert not os.path.exists(os.path.join(state, "workspace", "main", "notes.txt")), "only markdown is seeded"
assert os.readlink(os.path.join(tmp, "home-cache", "chroma")) == os.path.join(tmp, "chroma"), "gateway $HOME/.cache/chroma linked to the baked model"
assert os.readlink(os.path.join(state, "mempalace", ".cache", "chroma")) == os.path.join(tmp, "chroma")
assert os.path.isdir(os.path.join(state, "workspace", "main", "memory"))
open(soul, "w").write("edited by the agent\n")
subprocess.run([sys.executable, "-c", body], check=True, stdout=subprocess.DEVNULL)
assert open(soul).read() == "edited by the agent\n", "second boot must not overwrite"
print("persona seeding ok (first boot seeds with placeholders, second boot keeps)")

# Environment notice (pack templates/ENVIRONMENT.md, spoke-base >= 0.1.2): rendered with the built-in tenant
# facts plus pack.placeholders into the workspace root, every pack persona dir and every imported
# workspace/personas/<id>/; refreshed when the rendered text changes (platform-owned), never left stale.
tpl_dir = os.path.join(tmp, "pack", "templates"); os.makedirs(tpl_dir)
body = body.replace('os.path.join("/axle/pack", "templates", "ENVIRONMENT.md")', json.dumps(os.path.join(tpl_dir, "ENVIRONMENT.md")))
open(os.path.join(tpl_dir, "ENVIRONMENT.md"), "w").write("# ENVIRONMENT.md\n{TENANT_NAME} ({TENANT_SLUG}) at {TENANT_HOSTNAME}; operator {HUB_OPERATOR}; roster {TENANT_ROSTER}\n")
os.makedirs(os.path.join(state, "workspace", "personas", "maria-legal"))
subprocess.run([sys.executable, "-c", body], check=True, stdout=subprocess.DEVNULL)
want = "# ENVIRONMENT.md\nexample (example) at ; operator Acme; roster canary, alpha\n"
for ws in ("", "main", os.path.join("personas", "maria-legal")):
    f = os.path.join(state, "workspace", ws, "ENVIRONMENT.md")
    assert os.path.isfile(f), f"notice missing in workspace/{ws}"
    assert open(f).read() == want, open(f).read()
open(os.path.join(state, "workspace", "main", "ENVIRONMENT.md"), "w").write("stale\n")
subprocess.run([sys.executable, "-c", body], check=True, stdout=subprocess.DEVNULL)
assert open(os.path.join(state, "workspace", "main", "ENVIRONMENT.md")).read() == want, "notice must be refreshed when it differs"
assert open(soul).read() == "edited by the agent\n", "persona files still untouched"
print("environment notice ok (root + pack personas + imported personas; refreshed when changed)")
PY

# pack.refreshPersonaFiles: ["AGENTS.md"] refreshes main's pack AGENTS.md while preserving an existing
# sidecar-managed live Specialist Directory block so a temporary Control API miss never blanks it.
render --set 'pack.refreshPersonaFiles[0]=AGENTS.md' > "$out"
python3 - "$out" <<'PY'
import json, os, subprocess, sys, tempfile, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
cc = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")
body = cc["args"][0].split("<<'PY'\n", 1)[1].rsplit("\nPY", 1)[0]
tmp = tempfile.mkdtemp()
state, defaults = os.path.join(tmp, "state"), os.path.join(tmp, "pack", "defaults")
base = os.path.join(tmp, "base.json")
body = body.replace('"/axle/base/openclaw.json"', json.dumps(base)).replace('"/home/node/.openclaw"', json.dumps(state)) \
           .replace('"/home/node/.openclaw/overlay"', json.dumps(os.path.join(state, "overlay"))) \
           .replace('"/axle/pack/defaults"', json.dumps(defaults)) \
           .replace('"/opt/mempalace/home/.cache/chroma"', json.dumps(os.path.join(tmp, "chroma"))) \
           .replace('"/home/node/.cache"', json.dumps(os.path.join(tmp, "home-cache")))
os.makedirs(os.path.join(defaults, "personas", "main")); os.makedirs(os.path.join(state, "overlay"))
os.makedirs(os.path.join(state, "workspace", "main")); os.makedirs(os.path.join(tmp, "home-cache"))
cfgsrc = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")["data"]["openclaw.json"]
open(base, "w").write(cfgsrc.replace("/home/node/.openclaw/overlay", os.path.join(state, "overlay")))
open(os.path.join(defaults, "personas", "main", "AGENTS.md"), "w").write("# Fresh pack AGENTS.md\n\nUpdated instructions.\n")
dir_block = (
    "<!-- axle:specialist-directory:start -->\n"
    "## Specialists\n\n| Seat | Owns | Do not send |\n|---|---|---|\n| `outlook` | Mail | CRM |\n"
    "<!-- axle:specialist-directory:end -->"
)
main_agents = os.path.join(state, "workspace", "main", "AGENTS.md")
open(main_agents, "w").write("# Old pack AGENTS.md\n\n" + dir_block + "\n")
subprocess.run([sys.executable, "-c", body], check=True, stdout=subprocess.DEVNULL)
got = open(main_agents, encoding="utf-8").read()
assert got == "# Fresh pack AGENTS.md\n\nUpdated instructions.\n\n" + dir_block + "\n", got
# Second boot is a no-op with identical output.
subprocess.run([sys.executable, "-c", body], check=True, stdout=subprocess.DEVNULL)
assert open(main_agents, encoding="utf-8").read() == got

# Orphan start marker without a well-formed block must NOT copy marker or user notes.
fresh_expected = "# Fresh pack AGENTS.md\n\nUpdated instructions.\n"
open(main_agents, "w").write(
    "# Old pack AGENTS.md\n\n<!-- axle:specialist-directory:start -->\n\n## My notes\nKeep safe.\n"
)
subprocess.run([sys.executable, "-c", body], check=True, stdout=subprocess.DEVNULL)
assert open(main_agents, encoding="utf-8").read() == fresh_expected

# Orphan start marker before a real well-formed block preserves ONLY the real block.
open(main_agents, "w").write(
    "# Old\n\n<!-- axle:specialist-directory:start -->\n\n## My notes\nOld.\n\n" + dir_block + "\n"
)
subprocess.run([sys.executable, "-c", body], check=True, stdout=subprocess.DEVNULL)
assert open(main_agents, encoding="utf-8").read() == "# Fresh pack AGENTS.md\n\nUpdated instructions.\n\n" + dir_block + "\n"

# Non-well-formed start/end pair (user content inside markers) must NOT be copied.
open(main_agents, "w").write(
    "# Old\n\n<!-- axle:specialist-directory:start -->\n\n## My notes\nNot a directory.\n\n<!-- axle:specialist-directory:end -->\n"
)
subprocess.run([sys.executable, "-c", body], check=True, stdout=subprocess.DEVNULL)
assert open(main_agents, encoding="utf-8").read() == fresh_expected

# Fenced code block containing marker text is ignored when no real block exists.
open(main_agents, "w").write("# Old\n\n```markdown\n" + dir_block + "\n```\n")
subprocess.run([sys.executable, "-c", body], check=True, stdout=subprocess.DEVNULL)
assert open(main_agents, encoding="utf-8").read() == fresh_expected

# When both a fenced example and a real block exist, ONLY the real block is preserved.
real_block = (
    "<!-- axle:specialist-directory:start -->\n"
    "## Specialists\n\n| Seat | Owns | Do not send |\n|---|---|---|\n| `sales` | Deals | Mail |\n"
    "<!-- axle:specialist-directory:end -->"
)
open(main_agents, "w").write("# Old\n\n```markdown\n" + dir_block + "\n```\n\n" + real_block + "\n")
subprocess.run([sys.executable, "-c", body], check=True, stdout=subprocess.DEVNULL)
assert open(main_agents, encoding="utf-8").read() == "# Fresh pack AGENTS.md\n\nUpdated instructions.\n\n" + real_block + "\n"
print("refreshPersonaFiles preserves main specialist directory block ok")
PY
pass
