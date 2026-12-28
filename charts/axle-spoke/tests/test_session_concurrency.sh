#!/usr/bin/env bash
# RL01 seam: gateway.agents.sessionConcurrency. Inert by default — the rendered openclaw.json must be
# byte-identical with default 0 / empty overrides, because OpenClaw 2026.9.5's strict config schema
# rejects unknown agents keys and the runtime registration is a separate slice. Non-zero values render
# agents.defaults.sessionConcurrency and per-agent agents.defaults.sessionConcurrency_<id> entries.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); vals=$(mktemp)

# T1: default render carries no sessionConcurrency anywhere.
render > "$out"
assert_not_grep 'sessionConcurrency' "$out" "default render has no sessionConcurrency"

cat > "$vals" <<'YAML'
gateway:
  agents:
    sessionConcurrency:
      default: 0
      overrides: {}
YAML
render -f "$vals" > "$out"
assert_not_grep 'sessionConcurrency' "$out" "explicit zero renders nothing"

cat > "$vals" <<'YAML'
gateway:
  agents:
    sessionConcurrency:
      default: 1
      overrides:
        main: 2
YAML
render -f "$vals" > "$out"
assert_grep '"sessionConcurrency": 1' "$out" "default cap renders into agents.defaults"
assert_grep '"sessionConcurrency_main": 2' "$out" "per-agent override renders"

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

pass
