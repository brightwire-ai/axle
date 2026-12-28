#!/usr/bin/env bash
# Public kiosk hostnames (edge.rewrites): nothing by default; one HTTPRoute per entry on the
# shared Gateway. One rule per entry: PathPrefix "/" with ReplacePrefixMatch "<prefix>/" — the only
# URLRewrite path type GKE's controller accepts (ReplaceFullPath is refused with GWCER104). A bare "/"
# arrives as "<prefix>/" and the pulse kiosk parser reads that as index.html. Backend is the pulse
# Service. The hostname is not added to the pulse HTTPRoute.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); vals=$(mktemp); err=$(mktemp)
common=(--set tenant.hostname=example.test --set pulse.enabled=true --set pulse.hostname=pulse.example.test)

render > "$out"
assert_not_grep 'axle.dev/component: edge-rewrite' "$out" "no rewrite route by default"
assert_not_grep 'URLRewrite' "$out" "no URLRewrite filter by default"

cat > "$vals" <<'YAML'
edge:
  rewrites:
    - hostname: exhibit.example.test
      service: pulse
      replacePrefix: /kiosk/exhibit
YAML
render "${common[@]}" -f "$vals" > "$out"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
routes = [d for d in docs if d["kind"] == "HTTPRoute" and d["metadata"]["labels"].get("axle.dev/component") == "edge-rewrite"]
assert len(routes) == 1, routes
r = routes[0]
assert r["metadata"]["name"] == "rewrite-exhibit-example-test", r["metadata"]["name"]
assert r["metadata"]["namespace"] == "spoke-example", r["metadata"]["namespace"]
assert r["spec"]["hostnames"] == ["exhibit.example.test"], r["spec"]["hostnames"]
parent = r["spec"]["parentRefs"][0]
assert parent["name"] == "axle-edge" and parent["sectionName"] == "https", parent
rules = r["spec"]["rules"]
assert len(rules) == 1, rules
prefix = rules[0]
assert "ReplaceFullPath" not in str(r), "GKE refuses ReplaceFullPath in URLRewrite (GWCER104)"
assert prefix["matches"] == [{"path": {"type": "PathPrefix", "value": "/"}}], prefix["matches"]
assert prefix["filters"] == [{"type": "URLRewrite", "urlRewrite": {"path": {"type": "ReplacePrefixMatch", "replacePrefixMatch": "/kiosk/exhibit/"}}}], prefix["filters"]
for rule in rules:
    assert rule["backendRefs"] == [{"group": "", "kind": "Service", "name": "pulse", "port": 3000, "weight": 1}], rule["backendRefs"]
pulse = next(d for d in docs if d["kind"] == "HTTPRoute" and d["metadata"]["name"] == "pulse")
assert pulse["spec"]["hostnames"] == ["pulse.example.test"], pulse["spec"]["hostnames"]
print("edge rewrites ok")
PY

expect_fail() {
  local needle="$1"; shift
  if render "$@" > /dev/null 2>"$err"; then
    fail "render succeeded; expected failure ($needle)"
  fi
  grep -q -- "$needle" "$err" || { echo "stderr:" >&2; cat "$err" >&2; fail "failure did not mention '$needle'"; }
}

expect_fail "value must be 'pulse'" "${common[@]}" --set 'edge.rewrites[0].hostname=exhibit.example.test' --set 'edge.rewrites[0].service=gateway' --set 'edge.rewrites[0].replacePrefix=/kiosk/exhibit'
expect_fail 'replacePrefix' "${common[@]}" --set 'edge.rewrites[0].hostname=exhibit.example.test' --set 'edge.rewrites[0].service=pulse' --set 'edge.rewrites[0].replacePrefix=/auth'
expect_fail 'must not contain ..' "${common[@]}" --set 'edge.rewrites[0].hostname=exhibit.example.test' --set 'edge.rewrites[0].service=pulse' --set 'edge.rewrites[0].replacePrefix=/kiosk/exhibit/../auth'
expect_fail 'collides with pulse.hostname' "${common[@]}" --set 'edge.rewrites[0].hostname=pulse.example.test' --set 'edge.rewrites[0].service=pulse' --set 'edge.rewrites[0].replacePrefix=/kiosk/exhibit'
expect_fail 'collides with pulse.hostname' "${common[@]}" --set 'edge.rewrites[0].hostname=example.test' --set 'edge.rewrites[0].service=pulse' --set 'edge.rewrites[0].replacePrefix=/kiosk/exhibit'

cat > "$vals" <<'YAML'
edge:
  redirects:
    - from: exhibit.example.test
      to: other.example.test
  rewrites:
    - hostname: exhibit.example.test
      service: pulse
      replacePrefix: /kiosk/exhibit
YAML
expect_fail 'collides with edge.redirects' "${common[@]}" -f "$vals"

cat > "$vals" <<'YAML'
edge:
  rewrites:
    - hostname: exhibit.example.test
      service: pulse
      replacePrefix: /kiosk/exhibit
    - hostname: exhibit.example.test
      service: pulse
      replacePrefix: /kiosk/exhibit
YAML
expect_fail 'is duplicated' "${common[@]}" -f "$vals"

expect_fail 'requires pulse.enabled' --set pulse.enabled=false --set 'edge.rewrites[0].hostname=exhibit.example.test' --set 'edge.rewrites[0].service=pulse' --set 'edge.rewrites[0].replacePrefix=/kiosk/exhibit'

cat > "$vals" <<'YAML'
modules:
  - name: site
    values:
      module:
        hostname: exhibit.example.test
edge:
  rewrites:
    - hostname: exhibit.example.test
      service: pulse
      replacePrefix: /kiosk/exhibit
YAML
expect_fail 'collides with a module hostname' "${common[@]}" -f "$vals"

cat > "$vals" <<'YAML'
edge:
  rewrites:
    - hostname: exhibit.example.test
      service: pulse
      replacePrefix: /kiosk/exhibit
YAML
if [ -n "${KUBECONFORM}" ]; then
  render "${common[@]}" -f "$vals" | "${KUBECONFORM}" -strict -ignore-missing-schemas -schema-location default \
    -schema-location 'https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json' \
    -kubernetes-version 1.31.0 >/dev/null || fail "kubeconform rejected the render"
fi
pass
