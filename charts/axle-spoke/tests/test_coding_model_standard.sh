#!/usr/bin/env bash
# Every boot, compose-config rewrites an engineering model that is still an inherited
# default to gateway.models.coding. An explicit pin stays. A per-persona subagents.model
# that is not a subscription chain is dropped.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v node >/dev/null || { echo "SKIP: node not installed"; exit 0; }
out=$(mktemp); work=$(mktemp -d)

# shellcheck disable=SC2119  # render chart defaults; helm overrides are written at the call
render > "$out"
python3 - "$out" "$work/standard.mjs" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
init = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")
script = init["args"][0]
start = script.index("model standard: no overlay roster")
# The node program starts at the heredoc after the env assignment.
marker = "node --input-type=module - <<'JS'\n"
at = script.rfind(marker, 0, start)
if at < 0:
    sys.exit("model standard script not rendered")
start = at + len(marker)
end = script.index("\nJS\n", start)
open(sys.argv[2], "w").write(script[start:end] + "\n")
text = script[start:end]
assert "AXLE_CODING_AGENTS" in script[at-400:at] or "codingAgents" in text
PY

mkdir -p "$work/oc/node_modules/json5" "$work/overlay"
echo '{"name":"openclaw"}' > "$work/oc/package.json"
echo '{"name":"json5","main":"index.mjs"}' > "$work/oc/node_modules/json5/package.json"
echo "import { parseJson5 } from '${REPO_DIR}/services/sidecar/src/json5.js'; export default { parse: parseJson5 };" \
  > "$work/oc/node_modules/json5/index.mjs"
cat > "$work/overlay/agents.local.json5" <<'J5'
// Tenant-owned overlay
{
  entries: {
    main: { name: "Chief", model: "litellm/claude-opus-5-high", subagents: { allowAgents: ["engineering"], model: "litellm/gemini-2.5-pro" } },
    engineering: { name: "Eng", model: "coder", subagents: { model: "litellm/gemini-2.5-pro" } },
    reviewer: { name: "Review", model: "litellm/gemini-2.5-pro" },
  },
}
J5
run() { OPENCLAW_ROOT="$work/oc" AXLE_CODING_MODEL=litellm/default AXLE_CODING_AGENTS=engineering OVERLAY="$work/overlay" node --input-type=module - < "$work/standard.mjs"; }
log=$(run)
echo "$log" | grep -q 'engineering.model = litellm/default' || fail "engineering not pinned ($log)"
echo "$log" | grep -q 'main.subagents.model removed' || fail "main subagents.model kept ($log)"
echo "$log" | grep -q 'engineering.subagents.model removed' || fail "engineering subagents.model kept ($log)"
node --input-type=module - "$work/overlay/agents.local.json5" <<JS || fail "normalized overlay"
import { readFileSync } from "node:fs";
import { parseJson5 } from "${REPO_DIR}/services/sidecar/src/json5.js";
import assert from "node:assert/strict";
const e = parseJson5(readFileSync(process.argv[2], "utf8")).entries;
assert.equal(e.main.model, "litellm/claude-opus-5-high", "planning seat model kept");
assert.deepEqual(e.main.subagents, { allowAgents: ["engineering"] });
assert.equal(e.engineering.model, "litellm/default");
assert.equal(e.engineering.subagents, undefined);
assert.equal(e.reviewer.model, "litellm/gemini-2.5-pro", "reviewer model kept");
JS
log=$(run)
echo "$log" | grep -q 'model standard: keep' || fail "second boot rewrote a standard overlay ($log)"
# A runtime specialist keeps a spawn model (the tail until the sidecar leads a subscription seat)
# and is added to main's allow list. Pack seats still lose theirs.
node --input-type=module - "$work/overlay/agents.local.json5" <<JS
import { readFileSync, writeFileSync } from "node:fs";
import { parseJson5 } from "${REPO_DIR}/services/sidecar/src/json5.js";
const path = process.argv[2];
const doc = parseJson5(readFileSync(path, "utf8"));
doc.entries.marketing = { name: "Marketing", model: "litellm/claude-opus-5-high", subagents: { allowAgents: [], model: "litellm/gemini-2.5-pro" } };
writeFileSync(path, JSON.stringify(doc));
JS
cat > "$work/overlay/specialists.local.json5" <<'J5'
{ "specialists": { "marketing": { "status": "active", "modelTier": "subscription", "modelTail": "litellm/default" } } }
J5
log=$(run)
echo "$log" | grep -q 'specialist marketing.subagents.model = litellm/default' || fail "specialist spawn model not kept ($log)"
echo "$log" | grep -q 'main.allowAgents += marketing' || fail "main cannot spawn the specialist ($log)"
node --input-type=module - "$work/overlay/agents.local.json5" <<JS
import { readFileSync } from "node:fs";
import { parseJson5 } from "${REPO_DIR}/services/sidecar/src/json5.js";
import assert from "node:assert/strict";
const e = parseJson5(readFileSync(process.argv[2], "utf8")).entries;
assert.equal(e.marketing.model, "litellm/claude-opus-5-high", "subscription seat model is the sidecar's job");
assert.equal(e.marketing.subagents.model, "litellm/default");
assert.ok(e.main.subagents.allowAgents.includes("marketing"));
assert.ok(e.main.subagents.allowAgents.includes("engineering"));
assert.equal(e.main.subagents.model, undefined);
assert.equal(e.engineering.model, "litellm/default");
JS
# max is pinned on both model and subagents.model and does not fall through to the coding tail.
node --input-type=module - "$work/overlay/agents.local.json5" <<JS
import { readFileSync, writeFileSync } from "node:fs";
import { parseJson5 } from "${REPO_DIR}/services/sidecar/src/json5.js";
const path = process.argv[2];
const doc = parseJson5(readFileSync(path, "utf8"));
doc.entries.counsel = { name: "Counsel", model: "xai/grok-4.7", subagents: { allowAgents: [], model: "openai/gpt-5.6-sol" } };
writeFileSync(path, JSON.stringify(doc));
JS
cat > "$work/overlay/specialists.local.json5" <<'J5'
{ "specialists": { "marketing": { "status": "active", "modelTier": "subscription", "modelTail": "litellm/default" }, "counsel": { "status": "active", "modelTier": "max", "modelTail": "litellm/default", "laneModel": "litellm/max" } } }
J5
log=$(run)
echo "$log" | grep -q 'specialist counsel.model = litellm/max' || fail "max seat not pinned ($log)"
echo "$log" | grep -q 'specialist counsel.subagents.model = litellm/max' || fail "max spawn not pinned ($log)"
node --input-type=module - "$work/overlay/agents.local.json5" <<JS
import { readFileSync } from "node:fs";
import { parseJson5 } from "${REPO_DIR}/services/sidecar/src/json5.js";
import assert from "node:assert/strict";
const e = parseJson5(readFileSync(process.argv[2], "utf8")).entries;
assert.equal(e.counsel.model, "litellm/max");
assert.equal(e.counsel.subagents.model, "litellm/max");
assert.equal(e.marketing.subagents.model, "litellm/default");
assert.equal(e.engineering.model, "litellm/default");
JS
# A review specialist without an explicit lane override uses the D7 reviewer alias.
cat > "$work/overlay/specialists.local.json5" <<'J5'
{ "specialists": { "counsel": { "status": "active", "modelTier": "review" } } }
J5
run >/dev/null
node --input-type=module - "$work/overlay/agents.local.json5" <<JS
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const e = JSON.parse(readFileSync(process.argv[2], "utf8")).entries;
assert.equal(e.counsel.model, "litellm/reviewer");
assert.equal(e.counsel.subagents.model, "litellm/reviewer");
JS
# A subscription chain written by the sidecar survives the next boot, including engineering and a spawn.
node --input-type=module - "$work/overlay/agents.local.json5" <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
const path = process.argv[2];
const doc = JSON.parse(readFileSync(path, "utf8"));
const chain = { primary: "openai/gpt-5.6-terra", fallbacks: ["litellm/default"] };
doc.entries.main.model = "litellm/default";
doc.entries.main.subagents = { allowAgents: ["engineering"], model: chain };
doc.entries.engineering.model = chain;
doc.entries.engineering.subagents = { model: chain };
doc.entries.reviewer = { name: "Review", model: "litellm/gemini-2.5-pro", subagents: { model: "litellm/gemini-2.5-pro" } };
writeFileSync(path, JSON.stringify(doc));
JS
log=$(run)
echo "$log" | grep -q 'reviewer.subagents.model removed' || fail "foreign spawn pin kept ($log)"
echo "$log" | grep -q 'engineering.model = litellm/default' && fail "subscription engineering chain was pinned ($log)"
node --input-type=module - "$work/overlay/agents.local.json5" <<'JS'
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const e = JSON.parse(readFileSync(process.argv[2], "utf8")).entries;
const chain = { primary: "openai/gpt-5.6-terra", fallbacks: ["litellm/default"] };
assert.deepEqual(e.engineering.model, chain);
assert.deepEqual(e.engineering.subagents.model, chain);
assert.deepEqual(e.main.subagents.model, chain);
assert.equal(e.reviewer.subagents, undefined);
assert.equal(e.reviewer.model, "litellm/gemini-2.5-pro");
JS
# An explicit engineering pin survives a restart. Inherited defaults still move to the coding alias.
node --input-type=module - "$work/overlay/agents.local.json5" <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
const path = process.argv[2];
const doc = JSON.parse(readFileSync(path, "utf8"));
doc.entries.engineering = {
  name: "Eng",
  model: "claude-opus-5-high",
  subagents: { model: { primary: "openai/gpt-5.6-sol" } },
};
writeFileSync(path, JSON.stringify(doc));
JS
log=$(run)
echo "$log" | grep -q 'engineering.model = litellm/default' && fail "non-LiteLLM engineering pin was rewritten ($log)"
node --input-type=module - "$work/overlay/agents.local.json5" <<'JS'
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const e = JSON.parse(readFileSync(process.argv[2], "utf8")).entries;
assert.equal(e.engineering.model, "claude-opus-5-high");
assert.deepEqual(e.engineering.subagents.model, { primary: "openai/gpt-5.6-sol" });
JS
log=$(run)
echo "$log" | grep -q 'model standard: keep' || fail "second boot rewrote an engineering pin ($log)"
node --input-type=module - "$work/overlay/agents.local.json5" <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
const path = process.argv[2];
const doc = JSON.parse(readFileSync(path, "utf8"));
const chain = { primary: "xai/grok-4.7", fallbacks: ["openai/gpt-5.6-sol"] };
doc.entries.engineering.model = chain;
writeFileSync(path, JSON.stringify(doc));
JS
log=$(run)
echo "$log" | grep -q 'engineering.model = litellm/default' && fail "subscription-only engineering chain was rewritten ($log)"
node --input-type=module - "$work/overlay/agents.local.json5" <<'JS'
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const e = JSON.parse(readFileSync(process.argv[2], "utf8")).entries;
assert.deepEqual(e.engineering.model, { primary: "xai/grok-4.7", fallbacks: ["openai/gpt-5.6-sol"] });
JS
log=$(run)
echo "$log" | grep -q 'model standard: keep' || fail "second boot rewrote a subscription-only chain ($log)"
# keepAsWritten engineering stays on coder across a restart. coder is an inherited default,
# so the same boot without the list rewrites it.
node --input-type=module - "$work/overlay/agents.local.json5" <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
const path = process.argv[2];
const doc = JSON.parse(readFileSync(path, "utf8"));
doc.entries.engineering = { name: "Eng", model: "coder" };
writeFileSync(path, JSON.stringify(doc));
JS
log=$(AXLE_MODEL_AUTH_CHAIN_KEEP_AS_WRITTEN=engineering run)
echo "$log" | grep -q 'engineering.model = litellm/default' && fail "keepAsWritten engineering was rewritten ($log)"
node --input-type=module - "$work/overlay/agents.local.json5" <<'JS'
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const e = JSON.parse(readFileSync(process.argv[2], "utf8")).entries;
assert.equal(e.engineering.model, "coder");
JS
log=$(AXLE_MODEL_AUTH_CHAIN_KEEP_AS_WRITTEN=engineering run)
echo "$log" | grep -q 'model standard: keep' || fail "second boot rewrote a keepAsWritten engineering seat ($log)"
node --input-type=module - "$work/overlay/agents.local.json5" <<'JS'
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
assert.equal(JSON.parse(readFileSync(process.argv[2], "utf8")).entries.engineering.model, "coder");
JS
rm -rf "$work" "$out"
pass
