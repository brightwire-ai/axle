#!/usr/bin/env bash
# Archive at boot (gateway templates F8/F9, archive-personas): compose-config carries out a pending
# overlay/.archive-request.json written by the sidecar before the seed step. Runs the rendered step against a
# scratch state tree laid out like the PVC and checks the moves, ARCHIVE.json, the done record and a rerun.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); work=$(mktemp -d)
# shellcheck disable=SC2119  # render chart defaults; helm overrides are written at the call
render > "$out"
python3 - "$out" "$work/archive.py" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
init = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")
script = init["args"][0]
start = script.index("<<'ARCHIVE'")
start = script.index("\n", start) + 1
end = script.index("\nARCHIVE\n", start)
assert end < script.index("compose-config ok"), "archive runs before the seed step"
open(sys.argv[2], "w").write(script[start:end] + "\n")
PY
S="$work/state"
mk() { mkdir -p "$(dirname "$S/$1")"; printf '%s' "${2:-x}" > "$S/$1"; }
mk workspace/main/MEMORY.md "old main"; mk workspace/sonya-support/MEMORY.md; mk workspace/reviewer/MEMORY.md keep
mk runtime/agents/main/sessions/sessions.json '{}'; mk runtime/agents/main/agent/openclaw-agent.sqlite
mk runtime/agents/main/agent/openclaw-agent.sqlite.generation-lock.sqlite
mk runtime/agents/main/agent/auth-profiles.json '{}'; mk mempalace/palace/chroma.sqlite3
mk overlay/agents.local.json5 '{ entries: {} }'
cat > "$S/overlay/.archive-request.json" <<'J'
{"directive":"d1","label":"hub-rebuild","personas":["main","sonya-support","governance"],"sessions":true,"palace":false,"resetRoster":true,"backup":"gs://b/x.tar.gz"}
J
run() { STATE="$S" OVERLAY="$S/overlay" python3 "$work/archive.py"; }
log=$(run); echo "$log" | grep -q 'trees moved' || fail "archive ran ($log)"
R="$S/archive/personas/hub-rebuild"
[ "$(cat "$R/main/workspace/MEMORY.md")" = "old main" ] || fail "main workspace archived"
[ -f "$R/sonya-support/workspace/MEMORY.md" ] || fail "sonya workspace archived"
[ -f "$R/main/sessions/sessions.json" ] && [ -f "$R/main/index/openclaw-agent.sqlite" ] || fail "sessions and index archived"
[ -f "$R/main/index/openclaw-agent.sqlite.generation-lock.sqlite" ] || fail "index lock files archived with the database"
[ "$(cat "$S/runtime/.reindex-agents")" = "$(printf 'main\nsonya-support\ngovernance')" ] || fail "reindex marker lists the archived seats"
[ -f "$R/overlay/agents.local.json5" ] && [ ! -e "$S/overlay/agents.local.json5" ] || fail "roster moved aside for reseed"
[ ! -e "$S/workspace/main" ] || fail "main workspace left for the seed step"
[ -f "$S/workspace/reviewer/MEMORY.md" ] || fail "unlisted persona untouched"
[ -f "$S/runtime/agents/main/agent/auth-profiles.json" ] || fail "agent runtime beyond sessions/index kept"
[ -f "$S/mempalace/palace/chroma.sqlite3" ] || fail "palace kept without palace=true"
[ ! -e "$S/overlay/.archive-request.json" ] && [ -f "$S/overlay/.archive-request.hub-rebuild.done.json" ] || fail "request marked done"
python3 - "$R/ARCHIVE.json" <<'PY' || fail "ARCHIVE.json content"
import json, sys
r = json.load(open(sys.argv[1]))
assert r["directive"] == "d1" and r["backup"] == "gs://b/x.tar.gz" and r["executedAt"]
st = {m["from"]: m["status"] for m in r["moved"]}
assert st["workspace/main"] == "moved" and st["workspace/governance"] == "missing", st
assert "runtime/agents/sonya-support/agent/openclaw-agent.sqlite" not in st, "absent derived files not listed"
PY
run | grep -q 'no pending request' || fail "rerun without a request is a no-op"
# shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
assert_grep 'reindex: \$a ok' "$out" "postStart hook rebuilds the index for the marker's seats"
# A second request for the same label is refused, not merged.
echo '{"label":"hub-rebuild","personas":["reviewer"]}' > "$S/overlay/.archive-request.json"
run | grep -q 'already exists' || fail "existing archive refused"
[ -f "$S/workspace/reviewer/MEMORY.md" ] || fail "refused request moved nothing"
rm -rf "$work" "$out"
pass
