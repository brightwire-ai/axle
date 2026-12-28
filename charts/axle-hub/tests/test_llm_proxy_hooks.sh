#!/usr/bin/env bash
# The llm-proxy hooks ConfigMap renders only when enabled, carries the module verbatim, and stays small.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)

render > "$out"
assert_eq "$(grep -c '^  name: llm-proxy-hooks$' "$out")" 0 "hooks ConfigMap absent by default"

render --set llmProxy.hooks.enabled=true > "$out"
assert_eq "$(grep -c '^  name: llm-proxy-hooks$' "$out")" 1 "hooks ConfigMap present when enabled"
assert_grep '^  axle_router.py: \|' "$out" "module key"
assert_grep 'class AxleRouterHook' "$out" "module body rendered"
assert_grep 'argocd.argoproj.io/sync-wave: "-6"' "$out" "hooks ConfigMap syncs before the proxy"
# A ConfigMap must stay well under the 1 MiB object limit; keep the module under 200 KiB.
size=$(wc -c < "${CHART_DIR}/files/llm-proxy-hooks/axle_router.py")
[ "$size" -lt 204800 ] || fail "axle_router.py is ${size} bytes (limit 204800)"
# The module never logs prompt content: no reference to message content in a log call.
! grep -nE 'log\.(info|warning|debug|error)\([^)]*(content|messages)' "${CHART_DIR}/files/llm-proxy-hooks/axle_router.py" \
  || fail "axle_router.py logs message content"
pass
