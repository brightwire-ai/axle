#!/usr/bin/env bash
# gateway.agents.bootstrapMaxChars / bootstrapTotalMaxChars: OpenClaw truncates each workspace bootstrap file
# at agents.defaults.bootstrapMaxChars (20000) and all of them at bootstrapTotalMaxChars (60000). The keys are
# rendered only when set (a migrated tenant's legacy AGENTS.md may be longer); unset leaves OpenClaw's defaults.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); cfg=$(mktemp)

render > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "default: no bootstrap keys in agents.defaults"
import json, sys
d = json.load(open(sys.argv[1]))["agents"]["defaults"]
assert "bootstrapMaxChars" not in d and "bootstrapTotalMaxChars" not in d, d
assert d["workspace"] == "/home/node/.openclaw/workspace" and d["model"]["primary"], d
PY

render --set gateway.agents.bootstrapMaxChars=32000 > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "per-file limit rendered as an integer, total untouched"
import json, sys
d = json.load(open(sys.argv[1]))["agents"]["defaults"]
assert d["bootstrapMaxChars"] == 32000 and isinstance(d["bootstrapMaxChars"], int), d
assert "bootstrapTotalMaxChars" not in d, d
PY

render --set gateway.agents.bootstrapMaxChars=32000 --set gateway.agents.bootstrapTotalMaxChars=90000 > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "both limits rendered"
import json, sys
d = json.load(open(sys.argv[1]))["agents"]["defaults"]
assert (d["bootstrapMaxChars"], d["bootstrapTotalMaxChars"]) == (32000, 90000), d
PY
! render --set gateway.agents.bootstrapMaxChars=0 >/dev/null 2>&1 || fail "schema must reject a non-positive limit"
pass "bootstrap limits"
