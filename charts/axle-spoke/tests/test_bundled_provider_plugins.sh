#!/usr/bin/env bash
# Bundled provider opt-in loads the plugin without treating it as a pack mount.
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp); cfg=$(mktemp)
# Default render enables both gateway-supported bundled providers (openai, xai) without
# duplicating openai (also allowed by memory.search) or adding pack load paths.
render > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
plugins = json.load(open(sys.argv[1]))["plugins"]
for pid in ("openai", "xai"):
    assert plugins["allow"].count(pid) == 1, f"{pid} count in allow: {plugins['allow']}"
    assert plugins["entries"][pid] == {"enabled": True}, f"{pid} entry: {plugins['entries'].get(pid)}"
    assert all(not path.endswith(f"/{pid}") for path in plugins["load"]["paths"]), plugins["load"]["paths"]
PY

# Explicit opt-out via empty list (with memory.search off) leaves both disabled.
render --set-json 'gateway.bundledProviderPlugins=[]' --set gateway.memory.search.enabled=false > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
plugins = json.load(open(sys.argv[1]))["plugins"]
for pid in ("openai", "xai"):
    assert pid not in plugins["allow"], plugins["allow"]
    assert pid not in plugins["entries"], plugins["entries"]
PY

# Single-provider override enables only the requested provider.
render --set 'gateway.bundledProviderPlugins={xai}' --set gateway.memory.search.enabled=false > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
plugins = json.load(open(sys.argv[1]))["plugins"]
assert plugins["allow"].count("xai") == 1
assert plugins["entries"]["xai"] == {"enabled": True}
assert "openai" not in plugins["allow"]
assert "openai" not in plugins["entries"]
assert all(not path.endswith("/xai") for path in plugins["load"]["paths"])
PY

# Registry parity: values.schema.json enum and modelAuthChain keys must match schemas/model-providers.v1.json.
python3 - "$(dirname "$0")/../../.." <<'PY'
import json, pathlib, sys
root = pathlib.Path(sys.argv[1])
reg = json.loads((root / "schemas/model-providers.v1.json").read_text())
schema = json.loads((root / "charts/axle-spoke/values.schema.json").read_text())
gw = [p["gateway"] for p in reg["providers"] if p.get("gateway", {}).get("supported") is True]
want_plugins = sorted(g["pluginId"] for g in gw)
got_plugins = sorted(schema["properties"]["gateway"]["properties"]["bundledProviderPlugins"]["items"]["enum"])
assert got_plugins == want_plugins, f"schema enum {got_plugins} != registry {want_plugins}"
chain_props = schema["properties"]["sidecar"]["properties"]["modelAuthChain"]["properties"]
for g in gw:
    assert g["defaultModelKey"] in chain_props, f"missing modelAuthChain.{g['defaultModelKey']}"
PY

# Non-gateway harnesses (Claude Code, Google Antigravity, Anthropic, Google, Codex) must be rejected by the schema.
for bad in anthropic claude google antigravity codex; do
  if render --set "gateway.bundledProviderPlugins[0]=$bad" >/dev/null 2>&1; then
    echo "FAIL: gateway.bundledProviderPlugins accepted non-gateway provider: $bad" >&2
    exit 1
  fi
done

pass
