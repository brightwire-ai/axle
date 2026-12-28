#!/usr/bin/env bash
# Default model catalog output token ceiling (issues #2357 and #2373):
# The chart default `litellm/default` entry must advertise maxTokens <= 65536
# (65536) so routes backed by or falling back to Vertex Gemini 3 Flash are not
# rejected with 400 INVALID_ARGUMENT, while still letting callers override
# gateway.models.catalog in values.
source "$(dirname "$0")/lib.sh"
skip_without_helm

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# 1. Default spoke render advertises maxTokens: 65536 for id: default.
# shellcheck disable=SC2119  # render chart defaults; overrides are passed below
render > "$tmp/default.yaml"
extract_base_config "$tmp/default.yaml" "$tmp/default.json"
python3 - "$tmp/default.json" <<'PY' || fail "default spoke catalog maxTokens"
import json, sys
cfg = json.load(open(sys.argv[1]))
models = {m["id"]: m for m in cfg["models"]["providers"]["litellm"]["models"]}
assert "default" in models, f"missing default model in catalog: {list(models)}"
default = models["default"]
assert default["maxTokens"] == 65536, (
    f"default catalog maxTokens must be 65536 for Vertex Gemini 3 Flash compatibility, got {default['maxTokens']}"
)
assert default["contextWindow"] == 1048576, default
assert models["gemini-2.5-pro"]["maxTokens"] == 65536, models["gemini-2.5-pro"]
assert models["gemini-2.5-flash"]["maxTokens"] == 65536, models["gemini-2.5-flash"]
print("default spoke render: default maxTokens=65536, contextWindow=1048576")
PY

# 2. Hub mode without a custom catalog inherits the same safe default.
render --set tenant.slug=hub --set hub.enabled=true > "$tmp/hub.yaml"
extract_base_config "$tmp/hub.yaml" "$tmp/hub.json"
python3 - "$tmp/hub.json" <<'PY' || fail "hub mode default catalog maxTokens"
import json, sys
cfg = json.load(open(sys.argv[1]))
models = {m["id"]: m for m in cfg["models"]["providers"]["litellm"]["models"]}
assert models["default"]["maxTokens"] == 65536, models["default"]
print("hub mode render: default maxTokens=65536")
PY

# 3. Callers can override gateway.models.catalog (both lower and higher ceilings).
cat > "$tmp/override-lower.yaml" <<'YAML'
gateway:
  models:
    catalog:
      - id: default
        name: Default (custom)
        reasoning: false
        contextWindow: 524288
        maxTokens: 32768
      - id: gemini-3-flash
        name: Gemini 3 Flash
        reasoning: false
        contextWindow: 1048576
        maxTokens: 65536
YAML
render -f "$tmp/override-lower.yaml" > "$tmp/override-lower.yaml.out"
extract_base_config "$tmp/override-lower.yaml.out" "$tmp/override-lower.json"
python3 - "$tmp/override-lower.json" <<'PY' || fail "override lower catalog"
import json, sys
cfg = json.load(open(sys.argv[1]))
models = {m["id"]: m for m in cfg["models"]["providers"]["litellm"]["models"]}
assert list(models) == ["default", "gemini-3-flash"], list(models)
assert models["default"]["maxTokens"] == 32768, models["default"]
assert models["default"]["contextWindow"] == 524288, models["default"]
assert models["gemini-3-flash"]["maxTokens"] == 65536, models["gemini-3-flash"]
print("catalog override (32768 + gemini-3-flash) ok")
PY

cat > "$tmp/override-higher.yaml" <<'YAML'
gateway:
  models:
    catalog:
      - id: default
        name: Default (high output)
        reasoning: false
        contextWindow: 1048576
        maxTokens: 131072
YAML
render -f "$tmp/override-higher.yaml" > "$tmp/override-higher.yaml.out"
extract_base_config "$tmp/override-higher.yaml.out" "$tmp/override-higher.json"
python3 - "$tmp/override-higher.json" <<'PY' || fail "override higher catalog"
import json, sys
cfg = json.load(open(sys.argv[1]))
models = {m["id"]: m for m in cfg["models"]["providers"]["litellm"]["models"]}
assert models["default"]["maxTokens"] == 131072, models["default"]
print("catalog override (131072) ok")
PY

pass
