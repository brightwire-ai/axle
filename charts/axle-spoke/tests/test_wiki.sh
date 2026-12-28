#!/usr/bin/env bash
# Spoke wiki (docs/runbooks/spoke-wiki.md): the `wiki` values reach compose-config as ENVIRONMENT.md
# builtins (WIKI_*), and the sidecar's loopback Control API proxy is configured from sidecar.controlProxy.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)

render > "$out"
assert_grep '"WIKI_ENABLED": "off"' "$out" "wiki off by default"
assert_grep '"WIKI_SCRIBE": "main"' "$out" "default scribe"
assert_grep 'AXLE_CONTROL_PROXY_ENABLED' "$out" "sidecar proxy env rendered"
assert_grep 'value: "runners,reviews,requests,spend,site-review,source,site-render,specialists,render,pageforge,hub-issue,hub-repo,web,builds,dashboards,datasets,pulls"' "$out" "default proxy resources (spend: plan C23; site-review GET; source GET; site-render GET; specialists; render POST diagram, plan P2-2; pageforge; hub-issue spoke filing; hub-repo platform reads; web Firecrawl proxy; builds Spoke Build Lane; dashboards GET render and preview; datasets GET manifests and preview; pulls GET)"
assert_grep 'AXLE_CONTROL_PROXY_URL: "http://127.0.0.1:9090/control-api"' "$out" "proxy url in gateway-env"

render --set wiki.enabled=true --set wiki.repo=your-org/content-repo --set wiki.scribe=main --set wiki.reviewer=pedro-product \
       --set sidecar.controlProxy.enabled=false > "$out"
assert_grep '"WIKI_ENABLED": "on"' "$out" "wiki on"
assert_grep '"WIKI_REPO": "your-org/content-repo"' "$out" "repo rendered"
assert_grep '"WIKI_REVIEWER": "pedro-product"' "$out" "reviewer rendered"
grep -A1 'AXLE_CONTROL_PROXY_ENABLED' "$out" | grep -q 'value: "false"' || fail "proxy can be disabled"
assert_not_grep 'AXLE_CONTROL_PROXY_URL' "$out" "no proxy url when the proxy is off"
# The token stays on the sidecar container only (chart invariant the proxy exists to preserve).
python3 - "$out" <<'PY'
import sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway":
        spec = d["spec"]["template"]["spec"]
        for c in spec["containers"] + spec.get("initContainers", []):
            names = [e["name"] for e in c.get("env", [])]
            if c["name"] == "gateway":
                assert "AXLE_CONTROL_API_TOKEN" not in names, "gateway container must not hold the Control API token"
            if c["name"] == "sidecar":
                assert "AXLE_CONTROL_API_TOKEN" in names
print("token placement ok")
PY
pass
