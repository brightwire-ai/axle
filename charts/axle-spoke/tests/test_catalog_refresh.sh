#!/usr/bin/env bash
# Remote model catalog refresh (OpenClaw models.catalogRefresh.enabled):
# the gateway's guarded fetch pins DNS and connects directly, so a refresh
# bypasses HTTP(S)_PROXY and is dropped when NetworkPolicy admits only the
# egress proxy. Behind a proxy the chart defaults the refresh off. An
# explicit gateway.models.catalogRefresh.enabled wins. With no proxy
# configured the key stays omitted and OpenClaw keeps its default (on).
source "$(dirname "$0")/lib.sh"
skip_without_helm

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

assert_refresh() {
  local json=$1 expected=$2 label=$3
  python3 - "$json" "$expected" "$label" <<'PY' || fail "$label"
import json, sys
cfg = json.load(open(sys.argv[1]))
expected, label = sys.argv[2], sys.argv[3]
models = cfg["models"]
refresh = models.get("catalogRefresh")
if expected == "omit":
    assert refresh is None, f"{label}: expected catalogRefresh omitted, got {refresh}"
else:
    want = expected == "true"
    assert isinstance(refresh, dict), f"{label}: catalogRefresh missing: {models}"
    assert refresh.get("enabled") is want, f"{label}: enabled={refresh.get('enabled')!r}, want {want}"
print(f"{label}: catalogRefresh {expected}")
PY
}

# 1. Default spoke render points HTTP(S)_PROXY at the platform egress proxy.
render > "$tmp/default.yaml"
extract_base_config "$tmp/default.yaml" "$tmp/default.json"
assert_refresh "$tmp/default.json" false "default spoke behind platform proxy"

# 2. Hub mode uses the same proxy path.
render --set tenant.slug=hub --set hub.enabled=true > "$tmp/hub.yaml"
extract_base_config "$tmp/hub.yaml" "$tmp/hub.json"
assert_refresh "$tmp/hub.json" false "hub behind platform proxy"

# 3. Tenant egress proxy on: still disabled, and the allowlist is unchanged.
cat > "$tmp/allow.yaml" <<'YAML'
egress:
  allowlist:
    - class: example
      hosts: [api.example.com]
YAML
render --set tenant.hostname=example.test -f "$tmp/allow.yaml" --set egress.proxy.enabled=true > "$tmp/tenant.yaml"
extract_base_config "$tmp/tenant.yaml" "$tmp/tenant.json"
assert_refresh "$tmp/tenant.json" false "tenant egress proxy"
python3 - "$tmp/tenant.yaml" <<'PY' || fail "tenant proxy allowlist must stay as rendered"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
conf = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "egress-proxy")["data"]["squid.conf"]
acl = [l.split()[-1] for l in conf.splitlines() if l.startswith("acl allowlist dstdomain")]
assert acl == ["api.example.com"], acl
print("tenant proxy allowlist unchanged")
PY

# 4. Explicit enable wins while the gateway is still behind a proxy.
render --set gateway.models.catalogRefresh.enabled=true > "$tmp/on.yaml"
extract_base_config "$tmp/on.yaml" "$tmp/on.json"
assert_refresh "$tmp/on.json" true "explicit enable behind proxy"

# 5. Explicit disable wins while the gateway is still behind a proxy.
render --set gateway.models.catalogRefresh.enabled=false > "$tmp/off.yaml"
extract_base_config "$tmp/off.yaml" "$tmp/off.json"
assert_refresh "$tmp/off.json" false "explicit disable behind proxy"

# 6. No proxy URL and no explicit value: omit the key so OpenClaw keeps its
# default. Chart schema requires platform.egressProxy.url, so this render
# skips schema validation.
"${HELM}" template test-release "${CHART_DIR}" --skip-schema-validation \
  --set platform.egressProxy.url= --set egress.proxy.enabled=false > "$tmp/noproxy.yaml"
extract_base_config "$tmp/noproxy.yaml" "$tmp/noproxy.json"
assert_refresh "$tmp/noproxy.json" omit "no proxy leaves OpenClaw default"

# 7. Fleet escape hatch: baseConfigOverrides merges last and can re-enable.
render --set gateway.baseConfigOverrides.models.catalogRefresh.enabled=true > "$tmp/override.yaml"
extract_base_config "$tmp/override.yaml" "$tmp/override.json"
assert_refresh "$tmp/override.json" true "baseConfigOverrides re-enable"

pass
