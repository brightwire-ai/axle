#!/usr/bin/env bash
# deployment-profile wiring: signedAdoptionRelease flows via gateway-env (AXLE_SIGNED_ADOPTION_RELEASE)
# with precedence top-level signedAdoptionRelease -> pack.pluginConfig.deployment-profile.signedAdoptionRelease
# -> deployed .Chart.Version (skipping bare 0.0.0-dev / 0.0.0 placeholders), without widening openclaw.json by default.
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp)
cfg=$(mktemp)
chart_copy=$(mktemp -d)
trap 'rm -rf "$out" "$cfg" "$chart_copy"' EXIT

cp -R "${CHART_DIR}/." "$chart_copy/"

render_with_chart_version() {
  local ver="$1"; shift
  sed -i -E "s/^version:.*/version: ${ver}/" "${chart_copy}/Chart.yaml"
  "${HELM}" template test-release "$chart_copy" "$@"
}

# 1. Local placeholder Chart.yaml (0.0.0-dev): default render omits AXLE_SIGNED_ADOPTION_RELEASE and openclaw.json keeps only profile.
render > "$out"
assert_not_grep 'AXLE_SIGNED_ADOPTION_RELEASE' "$out" "0.0.0-dev placeholder omits AXLE_SIGNED_ADOPTION_RELEASE"
extract_base_config "$out" "$cfg"
assert_grep '"profile": "managed-cloud"' "$cfg" "default deployment-profile config"
assert_not_grep '"signedAdoptionRelease"' "$cfg" "default openclaw.json omits signedAdoptionRelease"

# 1b. Bare 0.0.0 placeholder also omits AXLE_SIGNED_ADOPTION_RELEASE.
render_with_chart_version "0.0.0" > "$out"
assert_not_grep 'AXLE_SIGNED_ADOPTION_RELEASE' "$out" "0.0.0 placeholder omits AXLE_SIGNED_ADOPTION_RELEASE"

# 2. Published chart version fallback: default render carries deployed .Chart.Version without setting signedAdoptionRelease.
render_with_chart_version "0.4.45" > "$out"
assert_grep '^  AXLE_SIGNED_ADOPTION_RELEASE: "0\.4\.45"$' "$out" "published Chart.Version flows into gateway-env by default"
extract_base_config "$out" "$cfg"
assert_not_grep '"signedAdoptionRelease"' "$cfg" "Chart.Version fallback keeps openclaw.json schema-safe for older packs"

render_with_chart_version "0.0.0-dev.20261219120000" > "$out"
assert_grep '^  AXLE_SIGNED_ADOPTION_RELEASE: "0\.0\.0-dev\.20261219120000"$' "$out" "timestamped dev Chart.Version flows into gateway-env"

# 3. Top-level signedAdoptionRelease wins over both pluginConfig and .Chart.Version, without widening openclaw.json.
render_with_chart_version "0.4.45" \
  --set signedAdoptionRelease=v1.4.0 \
  --set pack.pluginConfig.deployment-profile.signedAdoptionRelease=v1.3.0 > "$out"
assert_grep '^  AXLE_SIGNED_ADOPTION_RELEASE: "v1\.4\.0"$' "$out" "top-level signedAdoptionRelease wins over pluginConfig and Chart.Version"

render_with_chart_version "0.4.45" --set signedAdoptionRelease=v1.4.0 > "$out"
assert_grep '^  AXLE_SIGNED_ADOPTION_RELEASE: "v1\.4\.0"$' "$out" "top-level signedAdoptionRelease rendered in gateway-env"
extract_base_config "$out" "$cfg"
assert_not_grep '"signedAdoptionRelease"' "$cfg" "top-level signedAdoptionRelease keeps openclaw.json schema-safe for older packs"

# 4. pluginConfig override applies when top-level signedAdoptionRelease is empty, overriding .Chart.Version.
render_with_chart_version "0.4.45" \
  --set pack.pluginConfig.deployment-profile.signedAdoptionRelease=0.0.0-dev.20261219120000 > "$out"
assert_grep '^  AXLE_SIGNED_ADOPTION_RELEASE: "0\.0\.0-dev\.20261219120000"$' "$out" "pluginConfig release overrides Chart.Version when top-level empty"
extract_base_config "$out" "$cfg"
assert_grep '"signedAdoptionRelease": "0\.0\.0-dev\.20261219120000"' "$cfg" "pluginConfig release rendered in openclaw.json"

# 5. Malformed signedAdoptionRelease is rejected by values.schema.json.
! render --set 'signedAdoptionRelease=bad value' >/dev/null 2>&1 || fail "whitespace release accepted"
! render --set 'signedAdoptionRelease=-leading-dash' >/dev/null 2>&1 || fail "leading-dash release accepted"

# 5b. Fleet schema aligns with chart schema: accepts "" and valid releases, rejects malformed values.
if python3 -c 'import jsonschema, yaml' 2>/dev/null; then
  python3 - "${REPO_DIR}/schemas/spoke-values.schema.json" <<'PY'
import json, sys, yaml, jsonschema
fleet = json.load(open(sys.argv[1]))
base = yaml.safe_load("""
profile: standard
tenant:
  hostname: canary.spokes.example.com
pack:
  name: spoke-base
  version: 1.2.3
  image: registry.example.com/axle/packs/spoke-base@sha256:0000000000000000000000000000000000000000000000000000000000000000
""")
for good in ("", "v1.4.0", "0.0.0-dev.20261219120000"):
    jsonschema.validate(dict(base, signedAdoptionRelease=good), fleet)
for bad in ("bad value", "-leading-dash"):
    try:
        jsonschema.validate(dict(base, signedAdoptionRelease=bad), fleet)
        raise SystemExit(f"fleet schema accepted {bad!r}")
    except jsonschema.ValidationError:
        pass
PY
fi

# 6. Runtime contract check with the rendered config and deployed Chart.Version env when node is available.
if command -v node >/dev/null 2>&1; then
  render_with_chart_version "0.4.45" > "$out"
  extract_base_config "$out" "$cfg"
  deployed_rel=$(grep -E '^  AXLE_SIGNED_ADOPTION_RELEASE:' "$out" | sed -E 's/^  AXLE_SIGNED_ADOPTION_RELEASE: "(.*)"$/\1/')
  assert_eq "$deployed_rel" "0.4.45" "extracted AXLE_SIGNED_ADOPTION_RELEASE"
  AXLE_SIGNED_ADOPTION_RELEASE="$deployed_rel" node - "${REPO_DIR}/plugins/deployment-profile/dist/index.js" "$cfg" <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const mod = require(process.argv[2]);
const openclaw = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
const tools = {};
mod.register({
  pluginConfig: openclaw.plugins.entries['deployment-profile'].config,
  runtime: {},
  registerTool(t) { tools[t.name] = t; },
});
(async () => {
  const res = await tools.deployment_profile_status.execute('chart-test', {});
  assert.ok(Array.isArray(res.content), 'content is array');
  const parsed = JSON.parse(res.content[0].text);
  assert.equal(parsed.profile, 'managed-cloud');
  assert.equal(parsed.signedAdoptionRelease, '0.4.45');
  assert.deepEqual(res.details, parsed);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
NODE
fi

pass
