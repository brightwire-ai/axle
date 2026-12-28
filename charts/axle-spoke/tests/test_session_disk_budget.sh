#!/usr/bin/env bash
# Session store disk budget and compaction caps (hub gateway OOM, 2026-10-11).
# OpenClaw's unset maxDiskBytes is 10Gi. The chart caps it from the gateway memory limit.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); cfg=$(mktemp)

assert_budget() {
  local label="$1" expected="$2"
  shift 2
  render "$@" > "$out"
  extract_base_config "$out" "$cfg"
  python3 - "$cfg" "$expected" "$label" <<'PY' || fail "$label"
import json, sys
cfg, expected, label = sys.argv[1], int(sys.argv[2]), sys.argv[3]
doc = json.load(open(cfg))
maint = doc["session"]["maintenance"]
assert maint["mode"] == "warn" and maint["maxEntries"] == 500 and maint["pruneAfter"] == "30d", maint
assert maint["maxDiskBytes"] == expected, f"{label}: maxDiskBytes {maint['maxDiskBytes']} != {expected}"
comp = doc["agents"]["defaults"]["compaction"]
assert comp["maxActiveTranscriptBytes"] == "768kb", comp
assert comp["model"] == "litellm/gemini-2.5-flash", comp
assert comp["timeoutSeconds"] == 120, comp
assert comp["mode"] == "safeguard" and comp["recentTurnsPreserve"] == 3, comp
assert "cleanup" not in doc["agents"]["defaults"]["subagents"], doc["agents"]["defaults"]["subagents"]
print(label, "ok", expected)
PY
}

assert_budget "lite 2Gi -> 256Mi floor" 268435456 --set profile=lite
assert_budget "standard 6Gi -> 768Mi" 805306368 --set profile=standard
assert_budget "regulated 4Gi -> 512Mi" 536870912 --set profile=regulated
assert_budget "1Gi limit stays at the 256Mi floor" 268435456 \
  --set profile=standard --set profiles.standard.resources.gateway.limits.memory=1Gi
assert_budget "32Gi limit stays at the 2Gi ceiling" 2147483648 \
  --set profile=standard --set profiles.standard.resources.gateway.limits.memory=32Gi
assert_budget "hub 16Gi -> 2Gi ceiling" 2147483648 \
  --set tenant.slug=hub --set hub.enabled=true \
  --set profiles.standard.resources.gateway.limits.memory=16Gi

# Hub and spokes share the fast compaction model unless a profile overrides it.
render --set profile=standard > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "spoke compaction model"
import json, sys
comp = json.load(open(sys.argv[1]))["agents"]["defaults"]["compaction"]
assert comp["model"] == "litellm/gemini-2.5-flash", comp
assert comp["timeoutSeconds"] == 120, comp
PY

render --set tenant.slug=hub --set hub.enabled=true \
  --set profiles.standard.resources.gateway.limits.memory=16Gi > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "hub compaction model"
import json, sys
comp = json.load(open(sys.argv[1]))["agents"]["defaults"]["compaction"]
auto = next(m for m in json.load(open(sys.argv[1]))["models"]["providers"]["litellm"]["models"] if m["id"] == "Auto")
assert comp["model"] == "litellm/gemini-2.5-flash", comp
assert auto["contextTokens"] == 252000 and auto["contextWindow"] == 272000, auto
PY

render --set profile=standard --set profiles.standard.runtime.compactionModel=litellm/custom-compactor > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "spoke compactionModel override"
import json, sys
assert json.load(open(sys.argv[1]))["agents"]["defaults"]["compaction"]["model"] == "litellm/custom-compactor"
PY

render --set tenant.slug=hub --set hub.enabled=true \
  --set profiles.standard.runtime.compactionModel=litellm/custom-compactor > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "hub compactionModel override wins over the default pin"
import json, sys
assert json.load(open(sys.argv[1]))["agents"]["defaults"]["compaction"]["model"] == "litellm/custom-compactor"
PY

render --set profile=standard --set profiles.standard.runtime.sessionMaxDiskBytes=123456789 > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "sessionMaxDiskBytes override"
import json, sys
assert json.load(open(sys.argv[1]))["session"]["maintenance"]["maxDiskBytes"] == 123456789
PY

pass
