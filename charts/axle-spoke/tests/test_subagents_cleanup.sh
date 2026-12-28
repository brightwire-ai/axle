#!/usr/bin/env bash
# agents.defaults.subagents.cleanup (GT06): OpenClaw 2026.9.5 rejects the key and the gateway exits at startup
# (tenant-d 2026-09-26), so it is rendered only when a profile sets runtime.subagentsCleanup.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); cfg=$(mktemp)

for p in lite standard regulated; do
  render --set profile=$p > "$out"
  extract_base_config "$out" "$cfg"
  python3 - "$cfg" <<'PY' || fail "$p: no cleanup key, other subagent bounds kept"
import json, sys
s = json.load(open(sys.argv[1]))["agents"]["defaults"]["subagents"]
assert "cleanup" not in s, s
assert s["maxSpawnDepth"] == 3 and s["archiveAfterMinutes"] == 30, s
PY
done

render --set profiles.standard.runtime.subagentsCleanup=keep > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "cleanup rendered when set"
import json, sys
assert json.load(open(sys.argv[1]))["agents"]["defaults"]["subagents"]["cleanup"] == "keep"
PY
pass "subagents cleanup"
