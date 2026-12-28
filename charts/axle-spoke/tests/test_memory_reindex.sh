#!/usr/bin/env bash
# Memory index self-heal (gateway postStart hook). Runs the rendered hook against stub `node` and `openclaw` binaries and
# checks that every seat whose vector search is paused is rebuilt (index scope changed, metadata missing), that the
# archive-personas marker seats are rebuilt too, that healthy seats are left alone, and that the marker goes only when
# every listed seat indexed. The rebuild runs in the background, so the hook itself returns at once.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); work=$(mktemp -d)
# shellcheck disable=SC2119  # render chart defaults; helm overrides are written at the call
render > "$out"
python3 - "$out" "$work/hook.sh" <<'PY'
import sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway":
        gw = next(c for c in d["spec"]["template"]["spec"]["containers"] if c["name"] == "gateway"); break
script = gw["lifecycle"]["postStart"]["exec"]["command"][-1]
assert script.rstrip().endswith("exit 0"), "hook must never fail the container"
open(sys.argv[2], "w").write(script.replace("/tmp/memory-reindex.log", sys.argv[2] + ".reindex.log").replace("/tmp/pack-crons.log", sys.argv[2] + ".crons.log"))
PY
sh -n "$work/hook.sh" || fail "postStart hook is not valid sh"

mkdir -p "$work/bin" "$work/state/runtime"
printf '#!/bin/sh\nexit 0\n' > "$work/bin/node"
cat > "$work/bin/openclaw" <<'SH'
#!/bin/sh
# memory status (all seats): main scope changed, finance never indexed, reviewer healthy.
if [ "$*" = "memory status" ]; then
  cat <<'TXT'
Memory Search (main)
Provider: openai (requested: openai)
Index identity: index scope changed (owner: configuration, code: scope)
Vector search: paused until memory is rebuilt
Memory Search (reviewer)
Provider: openai (requested: openai)
Memory Search (finance)
Index identity: index metadata is missing (owner: openclaw, code: metadata_missing)
Vector search: paused
TXT
  exit 0
fi
echo "$*" >> "$CALLS"
case "$*" in *"--agent gone"*) exit 1 ;; esac
exit 0
SH
chmod +x "$work/bin/node" "$work/bin/openclaw"

run_hook() {
  : > "$work/calls"
  PATH="$work/bin:$PATH" CALLS="$work/calls" OPENCLAW_STATE_DIR="$work/state/runtime" sh "$work/hook.sh"
  for _ in $(seq 1 50); do [ -s "$work/hook.sh.reindex.log" ] && grep -q "$1" "$work/hook.sh.reindex.log" && return 0; sleep 0.1; done
  fail "background reindex did not finish ($(cat "$work/hook.sh.reindex.log" 2>/dev/null))"
}

# 1. Paused seats plus the marker seat are rebuilt once each; the healthy seat is not; the marker goes.
printf 'main\nengineering\n' > "$work/state/runtime/.reindex-agents"
run_hook 'reindex: finance'
sort "$work/calls" > "$work/calls.sorted"
assert_eq "$(cat "$work/calls.sorted")" "$(printf 'memory status --index --agent engineering\nmemory status --index --agent finance\nmemory status --index --agent main')" "rebuilt seats"
for _ in $(seq 1 50); do [ -e "$work/state/runtime/.reindex-agents" ] || break; sleep 0.1; done
[ ! -e "$work/state/runtime/.reindex-agents" ] || fail "marker removed after every listed seat indexed"

# 2. A listed seat that fails keeps the marker for the next start; a paused-only failure would not.
rm -f "$work/hook.sh.reindex.log"
printf 'gone\n' > "$work/state/runtime/.reindex-agents"
run_hook 'reindex: gone failed'
[ -f "$work/state/runtime/.reindex-agents" ] || fail "marker kept when a listed seat failed"

rm -rf "$work" "$out"
pass
