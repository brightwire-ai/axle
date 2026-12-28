#!/usr/bin/env bash
# sidecar.hubChat: off by default, rejected on non-hub spokes, renders AXLE_HUB_CHAT_ENABLED on hub mode.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm

tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

# 1. Default off: no AXLE_HUB_CHAT_ENABLED env rendered.
render > "$tmp/default.yaml"
assert_not_grep 'AXLE_HUB_CHAT_ENABLED' "$tmp/default.yaml" "AXLE_HUB_CHAT_ENABLED must stay absent by default"

# 2. Spoke (hub.enabled=false) with sidecar.hubChat.enabled=true must fail render.
if render --set sidecar.hubChat.enabled=true >/dev/null 2>"$tmp/spoke.err"; then
  fail "sidecar.hubChat.enabled=true must fail render on a non-hub spoke"
fi
grep -q 'hub mode only' "$tmp/spoke.err" || fail "expected hub-mode guard error, got: $(cat "$tmp/spoke.err")"

# 3. Hub mode with sidecar.hubChat.enabled=true renders AXLE_HUB_CHAT_ENABLED and max timeout.
render --set hub.enabled=true --set tenant.slug=hub \
  --set sidecar.hubChat.enabled=true --set sidecar.hubChat.maxTimeoutSeconds=450 \
  > "$tmp/hub.yaml"

python3 - "$tmp/hub.yaml" <<'PY' || fail "hub sidecar env verification failed"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "gateway")
sidecar = next(c for c in dep["spec"]["template"]["spec"]["initContainers"] if c["name"] == "sidecar")
env = {e["name"]: e.get("value") for e in sidecar["env"]}
assert env.get("AXLE_HUB_CHAT_ENABLED") == "true", env
assert env.get("AXLE_HUB_CHAT_MAX_TIMEOUT_SECONDS") == "450", env
print("sidecar.hubChat hub-mode render ok")
PY

# 4. Schema rejects unknown keys and out-of-range timeout.
! render --set sidecar.hubChat.bogus=1 >/dev/null 2>&1 || fail "schema must reject unknown sidecar.hubChat keys"
! render --set sidecar.hubChat.maxTimeoutSeconds=901 >/dev/null 2>&1 || fail "schema must cap maxTimeoutSeconds at 900"

echo "PASS: test_hub_chat_sidecar"
