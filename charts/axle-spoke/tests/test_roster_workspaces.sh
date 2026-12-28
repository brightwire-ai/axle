#!/usr/bin/env bash
# pack.seedRosterWorkspaces: compose-config seeds each pack persona into the workspace its agents.local.json5
# entry names (migrated tenants: main at workspace/, others at workspace/personas/<id>/); paths outside
# workspace/ are ignored; off by default (workspace/<id>/ only). Runs the rendered helper against a scratch tree.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v node >/dev/null || { echo "SKIP: node not installed"; exit 0; }
out=$(mktemp); work=$(mktemp -d)
render > "$out"
assert_not_grep 'BEGIN roster-workspaces' "$out" "off by default"
assert_grep 'ws = roster_ws.get\(pid\) or os.path.join\(state, "workspace", pid\)' "$out" "seed loop falls back to workspace/<id>/"
render --set pack.seedRosterWorkspaces=true > "$out"
python3 - "$out" "$work/helper.py" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
script = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")["args"][0]
a = script.index("# BEGIN roster-workspaces"); b = script.index("# END roster-workspaces")
body = script[a:b]
lines = body.splitlines()
open(sys.argv[2], "w").write("import json, os\n" + "\n".join(l[14:] if l.startswith(" " * 14) else l for l in lines) + "\n")
PY
# Stand-in for OpenClaw's json5 (the fixture is JSON with line comments).
mkdir -p "$work/oc/node_modules/json5" "$work/state/overlay" "$work/state/workspace/personas/sophia"
echo '{"name":"openclaw"}' > "$work/oc/package.json"
echo 'module.exports = { parse: (t) => JSON.parse(t.replace(/^\s*\/\/.*$/mg, "")) };' > "$work/oc/node_modules/json5/index.js"
cat > "$work/state/overlay/agents.local.json5" <<J
// roster
{ "entries": {
  "main": { "workspace": "$work/state/workspace" },
  "sophia": { "workspace": "$work/state/workspace/personas/sophia" },
  "evil": { "workspace": "/etc" },
  "plain": { "name": "no workspace key" }
} }
J
all=$(cd "$work" && OPENCLAW_ROOT="$work/oc" python3 -c "
exec(open('helper.py').read())
import json; print(json.dumps(roster_workspaces('$work/state/overlay', '$work/state'), sort_keys=True))" 2>&1)
got=$(echo "$all" | tail -1)
python3 - "$got" "$work" <<'PY' || fail "roster workspaces ($all)"
import json, os, sys
m = json.loads(sys.argv[1]); w = os.path.realpath(sys.argv[2])
assert m == {"main": f"{w}/state/workspace", "sophia": f"{w}/state/workspace/personas/sophia"}, m
PY
echo "$all" | grep -q 'outside workspace/ ignored: evil' || fail "path outside workspace/ refused"
assert_not_grep 'roster_workspaces\(overlay, state, os\.path\.join\(defaults, "agents\.local\.json5"\)\)' "$out" "pack seed fallback stays off without refreshPersonaPolicy"

# First-boot new persona when pack.seedRosterWorkspaces=true AND pack.refreshPersonaPolicy=true:
# refreshPersonaPolicy runs after the Python seed step, so a newly introduced pack persona is not
# yet in overlay/agents.local.json5 on boot 1. roster_workspaces must consult defaults/agents.local.json5
# for entries missing from the live overlay, while keeping existing overlay entries authoritative
# (including entries that deliberately omit workspace) and rejecting paths outside workspace/.
out2=$(mktemp); work2=$(mktemp -d)
render --set pack.seedRosterWorkspaces=true --set pack.refreshPersonaPolicy=true > "$out2"
assert_grep 'roster_workspaces\(overlay, state, os\.path\.join\(defaults, "agents\.local\.json5"\)\)' "$out2" "refreshPersonaPolicy passes pack agents seed to roster_workspaces"
python3 - "$out2" "$work2/helper.py" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
script = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")["args"][0]
a = script.index("# BEGIN roster-workspaces"); b = script.index("# END roster-workspaces")
body = script[a:b]
lines = body.splitlines()
open(sys.argv[2], "w").write("import json, os\n" + "\n".join(l[14:] if l.startswith(" " * 14) else l for l in lines) + "\n")
PY
mkdir -p "$work2/oc/node_modules/json5" "$work2/state/overlay" "$work2/state/workspace/personas/sophia" "$work2/pack/defaults/personas/specialist" "$work2/pack/templates"
echo '{"name":"openclaw"}' > "$work2/oc/package.json"
echo 'module.exports = { parse: (t) => JSON.parse(t.replace(/^\s*\/\/.*$/mg, "")) };' > "$work2/oc/node_modules/json5/index.js"
cat > "$work2/state/overlay/agents.local.json5" <<J
// live overlay from previous pack (does not have specialist yet)
{ "entries": {
  "main": { "workspace": "$work2/state/workspace" },
  "sophia": { "workspace": "$work2/state/workspace/personas/sophia" },
  "plain": { "name": "existing entry with no workspace key" }
} }
J
cat > "$work2/pack/defaults/agents.local.json5" <<J
// upgraded pack seed adding specialist
{ "entries": {
  "main": { "workspace": "$work2/state/workspace/personas/main-override-ignored" },
  "plain": { "workspace": "$work2/state/workspace/personas/plain-ignored" },
  "specialist": { "workspace": "$work2/state/workspace/personas/specialist" },
  "evil-seed": { "workspace": "/etc" }
} }
J
all2=$(cd "$work2" && OPENCLAW_ROOT="$work2/oc" python3 -c "
exec(open('helper.py').read())
import json; print(json.dumps(roster_workspaces('$work2/state/overlay', '$work2/state', '$work2/pack/defaults/agents.local.json5'), sort_keys=True))" 2>&1)
got2=$(echo "$all2" | tail -1)
python3 - "$got2" "$work2" <<'PY' || fail "first-boot roster workspaces ($all2)"
import json, os, sys
m = json.loads(sys.argv[1]); w = os.path.realpath(sys.argv[2])
assert m == {
    "main": f"{w}/state/workspace",
    "sophia": f"{w}/state/workspace/personas/sophia",
    "specialist": f"{w}/state/workspace/personas/specialist",
}, m
PY
echo "$all2" | grep -q 'outside workspace/ ignored: evil-seed' || fail "seed path outside workspace/ refused ($all2)"

# Missing or corrupt pack seed must not break existing overlay resolution.
all3=$(cd "$work2" && OPENCLAW_ROOT="$work2/oc" python3 -c "
exec(open('helper.py').read())
import json; print(json.dumps(roster_workspaces('$work2/state/overlay', '$work2/state', '$work2/pack/defaults/missing.json5'), sort_keys=True))" 2>&1)
got3=$(echo "$all3" | tail -1)
python3 - "$got3" "$work2" <<'PY' || fail "missing seed fallback ($all3)"
import json, os, sys
m = json.loads(sys.argv[1]); w = os.path.realpath(sys.argv[2])
assert m == {"main": f"{w}/state/workspace", "sophia": f"{w}/state/workspace/personas/sophia"}, m
PY
echo "{not valid json" > "$work2/pack/defaults/broken.json5"
all4=$(cd "$work2" && OPENCLAW_ROOT="$work2/oc" python3 -c "
exec(open('helper.py').read())
import json; print(json.dumps(roster_workspaces('$work2/state/overlay', '$work2/state', '$work2/pack/defaults/broken.json5'), sort_keys=True))" 2>&1)
got4=$(echo "$all4" | tail -1)
python3 - "$got4" "$work2" <<'PY' || fail "corrupt seed fallback ($all4)"
import json, os, sys
m = json.loads(sys.argv[1]); w = os.path.realpath(sys.argv[2])
assert m == {"main": f"{w}/state/workspace", "sophia": f"{w}/state/workspace/personas/sophia"}, m
PY

# End-to-end compose-config Python seed block: boot 1 seeds specialist markdown and ENVIRONMENT.md
# directly into workspace/personas/specialist/, never workspace/specialist/SOUL.md.
python3 - "$out2" "$work2" <<'PY'
import json, os, subprocess, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
work = sys.argv[2]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
cc = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")
body = cc["args"][0].split("<<'PY'\n", 1)[1].rsplit("\nPY", 1)[0]
state = os.path.join(work, "state")
defaults = os.path.join(work, "pack", "defaults")
base = os.path.join(work, "base.json")
body = (
    body.replace('"/axle/base/openclaw.json"', json.dumps(base))
    .replace('"/home/node/.openclaw"', json.dumps(state))
    .replace('"/home/node/.openclaw/overlay"', json.dumps(os.path.join(state, "overlay")))
    .replace('"/axle/pack/defaults"', json.dumps(defaults))
    .replace('"/opt/mempalace/home/.cache/chroma"', json.dumps(os.path.join(work, "chroma")))
    .replace('"/home/node/.cache"', json.dumps(os.path.join(work, "home-cache")))
    .replace('os.path.join("/axle/pack", "templates", "ENVIRONMENT.md")', json.dumps(os.path.join(work, "pack", "templates", "ENVIRONMENT.md")))
)
os.makedirs(os.path.join(work, "home-cache"), exist_ok=True)
cfgsrc = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base")["data"]["openclaw.json"]
open(base, "w").write(cfgsrc.replace("/home/node/.openclaw/overlay", os.path.join(state, "overlay")))
open(os.path.join(defaults, "personas", "specialist", "SOUL.md"), "w").write("Specialist soul\n")
open(os.path.join(defaults, "personas", "specialist", "AGENTS.md"), "w").write("Specialist agents\n")
open(os.path.join(work, "pack", "templates", "ENVIRONMENT.md"), "w").write("# ENV\n{TENANT_SLUG}\n")
env = {**os.environ, "OPENCLAW_ROOT": os.path.join(work, "oc")}
subprocess.run([sys.executable, "-c", body], check=True, env=env, stdout=subprocess.DEVNULL)
for name in ("SOUL.md", "AGENTS.md", "ENVIRONMENT.md"):
    dst = os.path.join(state, "workspace", "personas", "specialist", name)
    assert os.path.isfile(dst), f"missing {dst}"
assert not os.path.exists(os.path.join(state, "workspace", "specialist", "SOUL.md")), "must not seed into workspace/<id>/"
assert not os.path.exists(os.path.join(state, "workspace", "specialist", "AGENTS.md")), "must not seed into workspace/<id>/"
PY
rm -rf "$work" "$out" "$work2" "$out2"
pass
