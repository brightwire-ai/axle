#!/usr/bin/env bash
# Hostname redirects (edge.redirects): nothing by default; one HTTPRoute per entry on the shared
# Gateway with the legacy hostname, a RequestRedirect filter to the Axle hostname (scheme https,
# statusCode 302 unless set), no backendRefs, optional path-prefix rules to another host first.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); vals=$(mktemp)
common=(--set tenant.hostname=example.test)

render "${common[@]}" > "$out"
assert_not_grep 'axle.dev/component: edge-redirect' "$out" "no redirect route by default"
assert_not_grep 'RequestRedirect' "$out" "no RequestRedirect filter by default"

cat > "$vals" <<'YAML'
edge:
  redirects:
    - from: boards.legacy.example.com
      to: example-boards.example.test
    - from: pulse.legacy.example.com
      to: example-pulse.example.test
      statusCode: 301
      paths:
        - prefix: /docs-site
          to: example-docs.example.test
          replacePrefix: /
YAML
render "${common[@]}" -f "$vals" > "$out"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
routes = {d["metadata"]["name"]: d for d in docs if d["kind"] == "HTTPRoute" and d["metadata"]["labels"].get("axle.dev/component") == "edge-redirect"}
assert set(routes) == {"redirect-boards-legacy-example-com", "redirect-pulse-legacy-example-com"}, set(routes)
b = routes["redirect-boards-legacy-example-com"]
assert b["metadata"]["namespace"] == "spoke-example", b["metadata"]["namespace"]
assert b["spec"]["hostnames"] == ["boards.legacy.example.com"], b["spec"]["hostnames"]
assert b["spec"]["parentRefs"][0]["name"] == "axle-edge" and b["spec"]["parentRefs"][0]["sectionName"] == "https"
assert len(b["spec"]["rules"]) == 1
r = b["spec"]["rules"][0]
assert "backendRefs" not in r, r
assert r["matches"] == [{"path": {"type": "PathPrefix", "value": "/"}}], r["matches"]
f = r["filters"][0]
assert f["type"] == "RequestRedirect" and f["requestRedirect"] == {"scheme": "https", "hostname": "example-boards.example.test", "statusCode": 302}, f
p = routes["redirect-pulse-legacy-example-com"]
rules = p["spec"]["rules"]
assert len(rules) == 2, rules
assert rules[0]["matches"][0]["path"] == {"type": "PathPrefix", "value": "/docs-site"}
rr = rules[0]["filters"][0]["requestRedirect"]
assert rr == {"scheme": "https", "hostname": "example-docs.example.test", "path": {"type": "ReplacePrefixMatch", "replacePrefixMatch": "/"}, "statusCode": 301}, rr
assert rules[1]["filters"][0]["requestRedirect"] == {"scheme": "https", "hostname": "example-pulse.example.test", "statusCode": 301}
# the tenant's own route and the modules are untouched
gw = next(d for d in docs if d["kind"] == "HTTPRoute" and d["metadata"]["name"] == "gateway")
assert gw["spec"]["hostnames"] == ["example.test"]
print("edge redirects ok")
PY
# schema: a redirect without `to` is rejected
if render "${common[@]}" --set 'edge.redirects[0].from=boards.legacy.example.com' > /dev/null 2>&1; then
  fail "edge.redirects entry without 'to' rendered"
fi
if [ -n "${KUBECONFORM}" ]; then
  render "${common[@]}" -f "$vals" | "${KUBECONFORM}" -strict -ignore-missing-schemas -schema-location default \
    -schema-location 'https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json' \
    -kubernetes-version 1.31.0 >/dev/null || fail "kubeconform rejected the render"
fi
pass
