#!/usr/bin/env bash
# Fleet tools.deny is authoritative for every persona when gateway.enforceGlobalToolDeny is on.
# Default off leaves compose-config and the rendered base config unchanged. A sandboxed exec
# profile whose fleet deny list omits exec keeps exec on engineering.
source "$(dirname "$0")/lib.sh"
skip_without_helm
command -v node >/dev/null || { echo "SKIP: node not installed"; exit 0; }

out=$(mktemp); cfg=$(mktemp); work=$(mktemp -d)
trap 'rm -rf "$out" "$cfg" "$work"' EXIT

extract_compose() {
  python3 - "$1" "$2" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
init = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "compose-config")
open(sys.argv[2], "w").write(init["args"][0])
PY
}

extract_deny_script() {
  python3 - "$1" "$2" <<'PY'
import sys
script = open(sys.argv[1]).read()
marker = "# global-tool-deny"
if marker not in script:
    sys.exit("global-tool-deny step missing")
start = script.index("node --input-type=module - <<'JS'\n", script.index(marker)) + len("node --input-type=module - <<'JS'\n")
end = script.index("\nJS\n", start)
open(sys.argv[2], "w").write(script[start:end] + "\n")
# The append runs after pack refresh and artifact handoff so those copies cannot drop it.
assert script.index("# artifact-handoff-allow") < script.index(marker)
PY
}

# json5 stand-in, same as the persona-policy chart test.
mkdir -p "$work/oc/node_modules/json5" "$work/overlay" "$work/base"
echo '{"name":"openclaw"}' > "$work/oc/package.json"
echo '{"name":"json5","main":"index.mjs"}' > "$work/oc/node_modules/json5/package.json"
echo "import { parseJson5 } from '${REPO_DIR}/services/sidecar/src/json5.js'; export default { parse: parseJson5 };" \
  > "$work/oc/node_modules/json5/index.mjs"

seed_overlay() {
  python3 - "$REPO_DIR/packs/spoke-base/defaults/agents.local.json5" "$work/overlay/agents.local.json5" <<'PY'
import sys
from pathlib import Path
# Keep a JSON overlay the append step can rewrite; the pack file is JSON5 with comments.
text = Path(sys.argv[1]).read_text()
Path(sys.argv[2]).write_text(text)
PY
}

run_append() {
  OPENCLAW_ROOT="$work/oc" OVERLAY="$work/overlay" BASE_CONFIG="$work/base/openclaw.json" \
    node --input-type=module - < "$work/deny.mjs"
}

# --- flag off: default render stays free of the new compose step ---
render --set tenant.hostname=example.test > "$out"
extract_compose "$out" "$work/compose-off.sh"
assert_not_grep 'global-tool-deny' "$work/compose-off.sh" "flag off omits the persona deny append"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
deny = json.load(open(sys.argv[1]))["tools"]["deny"]
assert deny == ["exec", "process", "openclaw", "gateway"], deny
PY

# --- flag on + fleet deny including exec and site_preview_push ---
render --set tenant.hostname=example.test \
  --set gateway.enforceGlobalToolDeny=true \
  --set 'gateway.baseConfigOverrides.tools.deny={exec,process,openclaw,gateway,site_preview_push}' \
  > "$out"
extract_base_config "$out" "$cfg"
cp "$cfg" "$work/base/openclaw.json"
python3 - "$cfg" <<'PY'
import json, sys
deny = json.load(open(sys.argv[1]))["tools"]["deny"]
assert deny == ["exec", "process", "openclaw", "gateway", "site_preview_push"], deny
PY
extract_compose "$out" "$work/compose-on.sh"
extract_deny_script "$work/compose-on.sh" "$work/deny.mjs"
seed_overlay
log=$(run_append)
echo "$log" | grep -q 'global tool deny: wrote' || fail "flag on rewrites persona deny ($log)"
node --input-type=module - "$work/overlay/agents.local.json5" <<JS || fail "engineering and reviewer deny lists"
import { readFileSync } from "node:fs";
import { parseJson5 } from "${REPO_DIR}/services/sidecar/src/json5.js";
import assert from "node:assert/strict";
const e = parseJson5(readFileSync(process.argv[2], "utf8")).entries;
assert.ok(e.engineering.tools.allow.includes("exec"), "engineering allow still lists exec");
assert.ok(e.engineering.tools.allow.includes("site_preview_push"), "engineering allow still lists site_preview_push");
assert.ok(e.engineering.tools.deny.includes("exec"), "engineering deny gains exec");
assert.ok(e.engineering.tools.deny.includes("site_preview_push"), "engineering deny gains site_preview_push");
assert.ok(e.engineering.tools.deny.includes("process"), "persona deny entries stay");
assert.ok(e.engineering.tools.deny.includes("message"), "persona deny entries stay");
assert.equal(e.reviewer.tools.allow.includes("exec"), false, "reviewer allow still omits exec");
assert.equal(e.reviewer.tools.allow.includes("site_preview_push"), false, "reviewer allow still omits site_preview_push");
assert.ok(e.reviewer.tools.deny.includes("exec"), "reviewer still denies exec");
assert.ok(e.main.tools.deny.includes("site_preview_push"), "every persona gains missing global denies");
JS
cp "$work/overlay/agents.local.json5" "$work/first"
log=$(run_append)
echo "$log" | grep -q 'global tool deny: keep' || fail "second boot keeps persona deny ($log)"
cmp -s "$work/first" "$work/overlay/agents.local.json5" || fail "second boot rewrote an unchanged overlay"

# --- sandboxed exec, fleet deny without exec: engineering keeps exec ---
profile=$("${HELM}" show values "${CHART_DIR}" | python3 -c 'import sys,yaml; print(yaml.safe_load(sys.stdin).get("profile") or "standard")')
render --set tenant.hostname=example.test \
  --set gateway.enforceGlobalToolDeny=true \
  --set "profiles.${profile}.exec.enabled=true" \
  --set "profiles.${profile}.exec.sandboxed=true" \
  --set 'gateway.baseConfigOverrides.tools.deny={openclaw,gateway}' \
  > "$out"
extract_base_config "$out" "$cfg"
cp "$cfg" "$work/base/openclaw.json"
python3 - "$cfg" <<'PY'
import json, sys
deny = json.load(open(sys.argv[1]))["tools"]["deny"]
assert "exec" not in deny, deny
assert deny == ["openclaw", "gateway"], deny
PY
extract_compose "$out" "$work/compose-exec.sh"
extract_deny_script "$work/compose-exec.sh" "$work/deny.mjs"
seed_overlay
run_append >/dev/null
node --input-type=module - "$work/overlay/agents.local.json5" <<JS || fail "engineering keeps exec when the fleet deny omits it"
import { readFileSync } from "node:fs";
import { parseJson5 } from "${REPO_DIR}/services/sidecar/src/json5.js";
import assert from "node:assert/strict";
const e = parseJson5(readFileSync(process.argv[2], "utf8")).entries;
assert.ok(e.engineering.tools.allow.includes("exec"), "engineering still allows exec");
assert.equal(e.engineering.tools.deny.includes("exec"), false, "engineering deny does not gain exec");
assert.ok(e.engineering.tools.deny.includes("openclaw"), "global deny still appends");
JS

pass
