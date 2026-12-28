#!/usr/bin/env bash
# Seat models follow the pack at boot (Casey 2026-10-20). With pack.refreshPersonaPolicy, compose-config
# copies each pack seat's model (primary and fallbacks) onto the live overlay. EC-like values: live main is
# openai/gpt-5.6-sol -> litellm/claude-opus-5-high, the pack chain (pack 0.2.54) is
# openai/gpt-5.6-sol -> litellm/default, and after the boot scripts main matches the pack. An explicit
# pack.seatModelOverrides entry wins for that seat. The coding-model standard pins an engineering
# model that is not a subscription chain to litellm/default and drops a non-subscription
# per-persona subagents.model. The OpenAI harness pin and plugins.deny stay.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v node >/dev/null || { echo "SKIP: node not installed"; exit 0; }
out=$(mktemp); work=$(mktemp -d); vals=$(mktemp)

cat > "$vals" <<'YAML'
tenant:
  slug: tenant-d
pack:
  refreshPersonaPolicy: true
  seatModelOverrides:
    reviewer:
      primary: litellm/gemini-2.5-pro
      fallbacks:
        - litellm/default
gateway:
  models:
    coding: litellm/default
    primary: litellm/default
YAML

render -f "$vals" > "$out"
python3 - "$out" "$work/refresh.mjs" "$work/standard.mjs" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
init = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")
script = init["args"][0]
marker = "node --input-type=module - <<'JS'\n"
starts = []
at = 0
while True:
    i = script.find(marker, at)
    if i < 0:
        break
    starts.append(i)
    at = i + len(marker)
if len(starts) != 3:
    sys.exit(f"expected policy refresh, model standard and artifact handoff, found {len(starts)} node scripts")
def grab(n, dest):
    start = starts[n] + len(marker)
    end = script.index("\nJS\n", start)
    open(dest, "w").write(script[start:end] + "\n")
grab(0, sys.argv[2])
grab(1, sys.argv[3])
refresh = open(sys.argv[2]).read()
assert "SEAT_MODEL_OVERRIDES" in refresh
assert '"reviewer"' in refresh
assert "litellm/gemini-2.5-pro" in refresh
handoff = script[starts[2]:script.index("\nJS\n", starts[2])]
assert "artifact_publish" in handoff and "artifact_office_package" in handoff
assert script.index("compose-config ok") < starts[0] < starts[1] < starts[2]
PY

cfg=$(mktemp)
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
cfg = json.load(open(sys.argv[1]))
assert cfg["models"]["providers"]["openai"] == {"agentRuntime": {"id": "openclaw"}}, cfg["models"]["providers"]["openai"]
assert cfg["plugins"]["deny"] == ["codex"], cfg["plugins"]["deny"]
assert "codex" not in cfg["plugins"]["allow"]
assert "codex" not in cfg["plugins"]["entries"]
assert cfg["agents"]["defaults"]["subagents"]["model"] == "litellm/default"
assert cfg["agents"]["defaults"]["model"]["primary"] == "litellm/default"
PY

mkdir -p "$work/oc/node_modules/json5" "$work/overlay"
echo '{"name":"openclaw"}' > "$work/oc/package.json"
echo '{"name":"json5","main":"index.mjs"}' > "$work/oc/node_modules/json5/package.json"
echo "import { parseJson5 } from '${REPO_DIR}/services/sidecar/src/json5.js'; export default { parse: parseJson5 };" \
  > "$work/oc/node_modules/json5/index.mjs"
# Pack 0.2.54 shape: EC main's fallback is litellm/default. Engineering still declares a claude chain
# and a per-persona subagents.model. The coding-model standard pins that non-subscription model.
cat > "$work/pack-agents.json5" <<'J5'
{
  entries: {
    main: {
      name: "Pack Main",
      skills: ["board-conventions"],
      model: { primary: "openai/gpt-5.6-sol", fallbacks: ["litellm/default"] },
      subagents: { allowAgents: ["engineering"], model: "litellm/gemini-2.5-pro" },
    },
    engineering: {
      name: "Engineering",
      model: { primary: "litellm/claude-opus-5-high", fallbacks: ["litellm/default"] },
      subagents: { model: "litellm/gemini-2.5-pro" },
    },
    reviewer: {
      name: "Review",
      model: { primary: "openai/gpt-5.6-sol", fallbacks: ["litellm/claude-opus-5-high"] },
    },
    leaf: { name: "Leaf", model: "litellm/default" },
  },
}
J5
# Live EC drift: main's fallback is still claude-opus, plus a Control API rename.
cat > "$work/overlay/agents.local.json5" <<'J5'
{
  entries: {
    main: {
      name: "Renamed by the tenant",
      description: "kept by the Control API",
      identity: { name: "Elena" },
      skills: ["old"],
      model: { primary: "openai/gpt-5.6-sol", fallbacks: ["litellm/claude-opus-5-high"] },
    },
    engineering: { name: "Eng", model: "coder" },
    reviewer: { name: "Reviewer", model: { primary: "openai/gpt-5.6-sol", fallbacks: ["litellm/claude-opus-5-high"] } },
    ops: { name: "Ops", model: "litellm/claude-opus-5-high" },
  },
}
J5

run_boot() {
  OPENCLAW_ROOT="$work/oc" PACK_AGENTS="$work/pack-agents.json5" OVERLAY="$work/overlay" \
    node --input-type=module - < "$work/refresh.mjs"
  OPENCLAW_ROOT="$work/oc" AXLE_CODING_MODEL=litellm/default AXLE_CODING_AGENTS=engineering OVERLAY="$work/overlay" \
    node --input-type=module - < "$work/standard.mjs"
}
log=$(run_boot)
echo "$log" | grep -q 'main.model refreshed from the pack (openai/gpt-5.6-sol -> litellm/default)' \
  || fail "main chain was not copied from the pack ($log)"
echo "$log" | grep -q 'reviewer.model kept as explicit override' || fail "reviewer override not applied ($log)"
echo "$log" | grep -q 'leaf added from the pack' || fail "string-model seat not added ($log)"
echo "$log" | grep -q 'engineering.model = litellm/default' || fail "engineering not pinned to the matrix ($log)"
echo "$log" | grep -q 'engineering.model refreshed from the pack' && fail "pack model was copied onto engineering ($log)"

node --input-type=module - "$work/overlay/agents.local.json5" <<JS || fail "refreshed EC overlay"
import { readFileSync } from "node:fs";
import { parseJson5 } from "${REPO_DIR}/services/sidecar/src/json5.js";
import assert from "node:assert/strict";
const e = parseJson5(readFileSync(process.argv[2], "utf8")).entries;
assert.deepEqual(e.main.model, { primary: "openai/gpt-5.6-sol", fallbacks: ["litellm/default"] }, "main chain is the pack chain");
assert.equal(e.main.name, "Renamed by the tenant", "Control API name kept");
assert.equal(e.main.description, "kept by the Control API");
assert.deepEqual(e.main.identity, { name: "Elena" });
assert.deepEqual(e.main.skills, ["board-conventions"]);
assert.deepEqual(e.main.subagents, { allowAgents: ["engineering"] }, "subagents.model stripped");
assert.equal(e.engineering.model, "litellm/default", "engineering stays on the matrix alias");
assert.equal(e.engineering.subagents, undefined);
assert.deepEqual(e.reviewer.model, { primary: "litellm/gemini-2.5-pro", fallbacks: ["litellm/default"] }, "explicit override wins");
assert.equal(e.reviewer.name, "Reviewer", "override does not replace the seat");
assert.equal(e.leaf.model, "litellm/default", "string pack model copied onto a new seat");
assert.equal(e.ops.model, "litellm/claude-opus-5-high", "seat the pack does not declare keeps its Control API model");
JS

cp "$work/overlay/agents.local.json5" "$work/first"
log=$(run_boot)
echo "$log" | grep -q 'persona policy: keep' || fail "second policy boot rewrote an unchanged overlay ($log)"
echo "$log" | grep -q 'model standard: keep' || fail "second standard boot rewrote a standard overlay ($log)"
cmp -s "$work/first" "$work/overlay/agents.local.json5" || fail "second boot changed the overlay"

# A pack entry that sets no model does not clear a live chain.
omit=$(mktemp -d)
mkdir -p "$omit/overlay"
cat > "$omit/pack.json5" <<'J5'
{ entries: { main: { name: "Pack Main", skills: ["board-conventions"] } } }
J5
cat > "$omit/overlay/agents.local.json5" <<'J5'
{ entries: { main: { name: "Renamed by the tenant", model: { primary: "openai/gpt-5.6-sol", fallbacks: ["litellm/claude-opus-5-high"] } } } }
J5
log=$(OPENCLAW_ROOT="$work/oc" PACK_AGENTS="$omit/pack.json5" OVERLAY="$omit/overlay" node --input-type=module - < "$work/refresh.mjs")
echo "$log" | grep -q 'main.model refreshed' && fail "omitted pack model cleared the live chain ($log)"
node --input-type=module - "$omit/overlay/agents.local.json5" <<JS || fail "omitted pack model changed main"
import { readFileSync } from "node:fs";
import { parseJson5 } from "${REPO_DIR}/services/sidecar/src/json5.js";
import assert from "node:assert/strict";
const e = parseJson5(readFileSync(process.argv[2], "utf8")).entries;
assert.deepEqual(e.main.model, { primary: "openai/gpt-5.6-sol", fallbacks: ["litellm/claude-opus-5-high"] });
assert.deepEqual(e.main.skills, ["board-conventions"]);
JS
rm -rf "$omit"

# Schema: engineering is not an override target, and an override requires the refresh flag.
set +e
render -f "$vals" --set pack.seatModelOverrides.engineering=litellm/claude-opus-5-high >/tmp/seat-model-eng.txt 2>/tmp/seat-model-eng.err
eng=$?
render --set pack.seatModelOverrides.main=litellm/default >/tmp/seat-model-flag.txt 2>/tmp/seat-model-flag.err
flag=$?
render -f "$vals" --set pack.seatModelOverrides.reviewer=gpt-5.6-sol >/tmp/seat-model-ref.txt 2>/tmp/seat-model-ref.err
ref=$?
set -e
[ "$eng" -ne 0 ] || fail "schema or template accepted an engineering model override"
cat /tmp/seat-model-eng.txt /tmp/seat-model-eng.err | grep -q 'cannot name engineering' || fail "engineering refusal missing: $(cat /tmp/seat-model-eng.err /tmp/seat-model-eng.txt)"
[ "$flag" -ne 0 ] || fail "override without refreshPersonaPolicy was accepted"
cat /tmp/seat-model-flag.txt /tmp/seat-model-flag.err | grep -q 'requires pack.refreshPersonaPolicy' || fail "refresh requirement missing: $(cat /tmp/seat-model-flag.err /tmp/seat-model-flag.txt)"
[ "$ref" -ne 0 ] || fail "schema accepted a model ref with no provider"

rm -rf "$work" "$out" "$vals" "$cfg" /tmp/seat-model-eng.txt /tmp/seat-model-eng.err /tmp/seat-model-flag.txt /tmp/seat-model-flag.err /tmp/seat-model-ref.txt /tmp/seat-model-ref.err
pass
