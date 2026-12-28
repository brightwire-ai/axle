#!/usr/bin/env bash
# ChatGPT-subscription models stay on the built-in harness. The openai provider
# overlay is a runtime pin, not a catalog, and codex is not allow-listed.
source "$(dirname "$0")/lib.sh"
skip_without_helm

out=$(mktemp); cfg=$(mktemp)
render > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
cfg = json.load(open(sys.argv[1]))
openai = cfg["models"]["providers"]["openai"]
assert openai == {"agentRuntime": {"id": "openclaw"}}, openai
assert "litellm" in cfg["models"]["providers"]
assert "codex" not in cfg["plugins"]["allow"]
assert "codex" not in cfg["plugins"]["entries"]
assert cfg["plugins"]["deny"] == ["codex"]
assert all(not path.endswith("/codex") for path in cfg["plugins"]["load"]["paths"])
PY

hub=$(mktemp); hubcfg=$(mktemp)
render --set tenant.slug=hub --set hub.enabled=true \
  --set tenant.gsaEmail=hub-gateway@example-project.iam.gserviceaccount.com \
  --set secrets.cluster.name=axle --set secrets.cluster.location=us-central1 \
  --set secrets.cluster.projectId=example-project \
  --set sidecar.identity.workloadPool=example-project.svc.id.goog > "$hub"
extract_base_config "$hub" "$hubcfg"
python3 - "$hubcfg" <<'PY'
import json, sys
cfg = json.load(open(sys.argv[1]))
assert cfg["models"]["providers"]["openai"]["agentRuntime"]["id"] == "openclaw"
assert "codex" not in cfg["plugins"]["allow"]
assert "codex" not in cfg["plugins"]["entries"]
assert cfg["plugins"]["deny"] == ["codex"]
PY

# baseConfigOverrides is merged last and can replace the pin. Litellm stays.
vals=$(mktemp)
printf '%s\n' 'gateway:' '  baseConfigOverrides:' '    models:' '      providers:' '        openai:' '          agentRuntime:' '            id: auto' > "$vals"
over=$(mktemp); overcfg=$(mktemp)
render -f "$vals" > "$over"
extract_base_config "$over" "$overcfg"
python3 - "$overcfg" <<'PY'
import json, sys
cfg = json.load(open(sys.argv[1]))
assert cfg["models"]["providers"]["openai"]["agentRuntime"]["id"] == "auto"
assert "litellm" in cfg["models"]["providers"]
PY

# An override that names the codex plugin is stripped. Deny stays, and the
# rendered config still has no codex entry, allow id, or load path.
vals=$(mktemp)
cat > "$vals" <<'YAML'
gateway:
  baseConfigOverrides:
    plugins:
      allow: ["policy-engine", "codex"]
      deny: []
      entries:
        codex:
          enabled: true
      load:
        paths: ["/axle/plugins-builtin/policy-engine", "/axle/plugins/codex"]
YAML
over=$(mktemp); overcfg=$(mktemp)
render -f "$vals" > "$over"
extract_base_config "$over" "$overcfg"
python3 - "$overcfg" <<'PY'
import json, sys
cfg = json.load(open(sys.argv[1]))
assert "codex" not in cfg["plugins"]["allow"], cfg["plugins"]["allow"]
assert "codex" not in cfg["plugins"]["entries"], cfg["plugins"]["entries"]
assert cfg["plugins"]["deny"] == ["codex"], cfg["plugins"]["deny"]
assert all(not path.endswith("/codex") for path in cfg["plugins"]["load"]["paths"])
assert "policy-engine" in cfg["plugins"]["allow"]
PY

set +e
render --set 'pack.plugins={codex}' >/tmp/codex-pack-render.txt 2>/tmp/codex-pack-render.err
rc=$?
set -e
[ "$rc" -ne 0 ] || fail "pack.plugins codex should be rejected"
grep -q "pack.plugins must not include codex" /tmp/codex-pack-render.err || fail "missing pack.plugins rejection"

set +e
render --set 'gateway.bundledProviderPlugins={codex}' >/tmp/codex-bundled-render.txt 2>/tmp/codex-bundled-render.err
rc=$?
set -e
[ "$rc" -ne 0 ] || fail "bundledProviderPlugins codex should be rejected"
# Helm 3: "gateway.bundledProviderPlugins.0: ... must be one of the following"
# Helm 4: "at '/gateway/bundledProviderPlugins/0': value must be one of 'openai', 'xai'"
# The template fail remains if schema validation is skipped.
if ! grep -Eq "bundledProviderPlugins(/0|\\.0).*one of|bundledProviderPlugins must not include codex" /tmp/codex-bundled-render.err; then
  echo "---- helm stderr ----" >&2
  cat /tmp/codex-bundled-render.err >&2
  fail "missing bundledProviderPlugins rejection"
fi

pass
