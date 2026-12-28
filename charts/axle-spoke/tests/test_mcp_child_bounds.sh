#!/usr/bin/env bash
# Session MCP children (mempalace-mcp and the service-child helpers) get an idle
# TTL in openclaw.json and a live cap in the gateway environment. Both are the
# chart defaults, and a spoke can override them.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

render >"$tmp/default.yaml"
extract_base_config "$tmp/default.yaml" "$tmp/default.json"
python3 - "$tmp/default.yaml" "$tmp/default.json" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
env = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "gateway-env")
cfg = json.load(open(sys.argv[2]))
assert cfg["mcp"]["sessionIdleTtlMs"] == 600000, cfg["mcp"]
assert env["data"]["AXLE_MCP_SESSION_IDLE_MS"] == "600000", env["data"]
assert env["data"]["AXLE_MCP_MAX_LIVE_RUNTIMES"] == "4", env["data"]
assert "mempalace" in cfg["mcp"]["servers"], "the memory server entry stays"
PY

render --set gateway.mcpChildren.sessionIdleTtlMs=0 --set gateway.mcpChildren.maxLiveRuntimes=8 >"$tmp/over.yaml"
extract_base_config "$tmp/over.yaml" "$tmp/over.json"
python3 - "$tmp/over.yaml" "$tmp/over.json" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
env = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "gateway-env")
cfg = json.load(open(sys.argv[2]))
assert cfg["mcp"]["sessionIdleTtlMs"] == 0, cfg["mcp"]
assert env["data"]["AXLE_MCP_SESSION_IDLE_MS"] == "0"
assert env["data"]["AXLE_MCP_MAX_LIVE_RUNTIMES"] == "8"
PY

pass
