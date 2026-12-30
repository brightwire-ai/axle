#!/usr/bin/env bash
# Per-agent session concurrency config seam (docs/runbooks/agent-session-concurrency.md).
# Default 0 / no positive overrides leaves openclaw.json byte-identical (key omitted).
# Active config renders the structured agents.defaults.sessionConcurrency object matching
# the patched OpenClaw 2026.10.35 schema.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); cfg=$(mktemp); vals=$(mktemp)
trap 'rm -f "$out" "$cfg" "$vals"' EXIT

# T1: default render carries no sessionConcurrency anywhere.
render > "$out"
assert_not_grep 'sessionConcurrency' "$out" "default render has no sessionConcurrency"

# T2: explicit zeros render nothing.
cat > "$vals" <<'YAML'
gateway:
  agents:
    sessionConcurrency:
      default: 0
      overrides:
        main: 0
YAML
render -f "$vals" > "$out"
assert_not_grep 'sessionConcurrency' "$out" "explicit zeros render nothing"

# T3: active config renders structured object preserving explicit 0 override.
cat > "$vals" <<'YAML'
gateway:
  agents:
    sessionConcurrency:
      default: 1
      overrides:
        main: 2
        reviewer: 0
      maxWaitMs: 30000
      maxQueuePerAgent: 25
YAML
render -f "$vals" > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
sc = data["agents"]["defaults"]["sessionConcurrency"]
assert sc == {
    "default": 1,
    "overrides": {"main": 2, "reviewer": 0},
    "maxWaitMs": 30000,
    "maxQueuePerAgent": 25,
}, sc
assert not any(k.startswith("sessionConcurrency_") for k in data["agents"]["defaults"])
print("structured sessionConcurrency render ok")
PY

# T4: overrides-only (default 0, positive override) renders default 0 + override.
cat > "$vals" <<'YAML'
gateway:
  agents:
    sessionConcurrency:
      default: 0
      overrides:
        main: 2
YAML
render -f "$vals" > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
data = json.load(open(sys.argv[1], encoding="utf-8"))
sc = data["agents"]["defaults"]["sessionConcurrency"]
assert sc == {
    "default": 0,
    "overrides": {"main": 2},
    "maxWaitMs": 60000,
    "maxQueuePerAgent": 100,
}, sc
print("overrides-only sessionConcurrency render ok")
PY

# T5: schema rejects malformed values.
cat > "$vals" <<'YAML'
gateway:
  agents:
    sessionConcurrency:
      default: -1
YAML
if render -f "$vals" > /dev/null 2>&1; then
  fail "negative default accepted"
fi
echo "negative default rejected ok"

cat > "$vals" <<'YAML'
gateway:
  agents:
    sessionConcurrency:
      overrides:
        main: "two"
YAML
if render -f "$vals" > /dev/null 2>&1; then
  fail "non-integer override accepted"
fi
echo "non-integer override rejected ok"

cat > "$vals" <<'YAML'
gateway:
  agents:
    sessionConcurrency:
      overrides:
        "Bad Key": 2
YAML
if render -f "$vals" > /dev/null 2>&1; then
  fail "invalid override key accepted"
fi
echo "invalid override key rejected ok"

cat > "$vals" <<'YAML'
gateway:
  agents:
    sessionConcurrency:
      maxWaitMs: 0
YAML
if render -f "$vals" > /dev/null 2>&1; then
  fail "non-positive maxWaitMs accepted"
fi
echo "non-positive maxWaitMs rejected ok"

cat > "$vals" <<'YAML'
gateway:
  agents:
    sessionConcurrency:
      maxQueuePerAgent: -1
YAML
if render -f "$vals" > /dev/null 2>&1; then
  fail "negative maxQueuePerAgent accepted"
fi
echo "negative maxQueuePerAgent rejected ok"

pass
