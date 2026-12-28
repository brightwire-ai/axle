#!/usr/bin/env bash
# document-extract is the bundled PDF plugin (@openclaw/document-extract-plugin).
# Exclusive plugins.allow keeps it off unless the chart names it. It stays bundled:
# allow plus enabled, never a load path (a path-loaded copy is origin config).
# A values file that replaces plugins.allow and plugins.deny cannot drop it or deny
# it. codex stays denied and is not allowed. artifact-outbox stays chart-owned.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); cfg=$(mktemp)

assert_pdf() {
  python3 - "$1" <<'PY'
import json, sys
p = json.load(open(sys.argv[1]))["plugins"]
assert p["allow"].count("document-extract") == 1, p["allow"]
entry = p["entries"]["document-extract"]
assert entry == {"enabled": True}, entry
assert "document-extract" not in p.get("deny", []), p.get("deny")
assert all("document-extract" not in path for path in p["load"]["paths"]), p["load"]["paths"]
assert "codex" not in p["allow"], p["allow"]
assert "codex" in p.get("deny", []), p.get("deny")
assert "artifact-outbox" in p["allow"], p["allow"]
PY
}

# Default gateway: every persona on this render shares the base plugin list.
render > "$out"
extract_base_config "$out" "$cfg"
assert_pdf "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
p = json.load(open(sys.argv[1]))["plugins"]
assert p["deny"] == ["codex"], p["deny"]
assert "/axle/plugins-builtin/artifact-outbox" in p["load"]["paths"], p["load"]["paths"]
PY

# baseConfigOverrides replaces allow, load.paths, and deny, and turns the entry off.
# The chart puts document-extract back without a load path, and still puts artifact-outbox back.
block=$(mktemp)
cat > "$block" <<'YAML'
gateway:
  baseConfigOverrides:
    plugins:
      allow:
        - policy-engine
      load:
        paths:
          - /axle/plugins-builtin/policy-engine
          - /opt/openclaw/dist/extensions/document-extract
      entries:
        document-extract:
          enabled: false
      deny:
        - document-extract
YAML
render -f "$block" > "$out"
extract_base_config "$out" "$cfg"
assert_pdf "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
p = json.load(open(sys.argv[1]))["plugins"]
assert p["allow"] == ["policy-engine", "artifact-outbox", "document-extract"], p["allow"]
assert p["load"]["paths"] == [
    "/axle/plugins-builtin/policy-engine",
    "/axle/plugins-builtin/artifact-outbox",
], p["load"]["paths"]
assert p["deny"] == ["codex"], p["deny"]
assert p["entries"]["artifact-outbox"]["enabled"] is True
assert p["entries"]["artifact-outbox"]["config"]["enabled"] is True
PY

# A pack that names the id must not path-load a second copy or list it twice.
packplug=$(mktemp)
cat > "$packplug" <<'YAML'
pack:
  plugins:
    - document-extract
    - litellm-end-user
YAML
render -f "$packplug" > "$out"
extract_base_config "$out" "$cfg"
assert_pdf "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
p = json.load(open(sys.argv[1]))["plugins"]
assert "/axle/plugins/document-extract" not in p["load"]["paths"], p["load"]["paths"]
assert "litellm-end-user" in p["allow"], p["allow"]
PY

# A channel-on gateway (Mattermost) gets the same bundled plugin, still with no load path.
render --set gateway.channels.mattermost.enabled=true > "$out"
extract_base_config "$out" "$cfg"
assert_pdf "$cfg"
python3 - "$cfg" <<'PY'
import json, sys
p = json.load(open(sys.argv[1]))["plugins"]
assert "mattermost" in p["allow"], p["allow"]
assert p["entries"]["mattermost"] == {"enabled": True}
PY

pass
