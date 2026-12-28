#!/usr/bin/env bash
# Channel plugins: bundled in the gateway image, never loaded from a path (origin "config" is
# refused the channel ingress queue by OpenClaw 2026.9.5; docs/runbooks/channels.md).
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp); cfg=$(mktemp)

render --set gateway.channels.mattermost.enabled=true > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "mattermost enabled: plugin wiring"
import json, sys
c = json.load(open(sys.argv[1])); p = c["plugins"]
assert "mattermost" in p["allow"], p["allow"]
assert p["entries"]["mattermost"] == {"enabled": True}, p["entries"].get("mattermost")
assert not [x for x in p["load"]["paths"] if "mattermost" in x or "msteams" in x], p["load"]["paths"]
assert p["load"]["paths"][0] == "/axle/plugins-builtin/policy-engine", p["load"]["paths"]
mm = c["channels"]["mattermost"]
assert mm["enabled"] is True and mm["botToken"] == "${MATTERMOST_BOT_TOKEN}", mm
assert mm["baseUrl"] == "http://mattermost.spoke-example.svc:8065", mm["baseUrl"]
# Chart values default true; template also hard-defaults true if omitted (Casey 2026-09-23).
assert mm.get("requireMention") is True, mm
# A thread-start mention must not carry to later posts (Casey 2026-09-30).
assert mm.get("implicitMentions") == {"threadParticipation": False, "replyToBot": False, "quotedBot": False}, mm
PY
assert_not_grep 'plugins-builtin/mattermost' "$out" "no path load for the mattermost plugin"

# Explicit false still wins over the hard default.
render --set gateway.channels.mattermost.enabled=true --set gateway.channels.mattermost.requireMention=false > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "mattermost requireMention explicit false"
import json, sys
mm = json.load(open(sys.argv[1]))["channels"]["mattermost"]
assert mm.get("requireMention") is False, mm
PY

# Implicit mentions stay off when the values key is omitted; an explicit true opts one back in.
render --set gateway.channels.mattermost.enabled=true --set gateway.channels.mattermost.implicitMentions=null \
  > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "mattermost implicitMentions omitted"
import json, sys
mm = json.load(open(sys.argv[1]))["channels"]["mattermost"]
assert mm["implicitMentions"] == {"threadParticipation": False, "replyToBot": False, "quotedBot": False}, mm
PY
render --set gateway.channels.mattermost.enabled=true \
  --set gateway.channels.mattermost.implicitMentions.threadParticipation=true > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "mattermost implicitMentions explicit true"
import json, sys
mm = json.load(open(sys.argv[1]))["channels"]["mattermost"]
assert mm["implicitMentions"] == {"threadParticipation": True, "replyToBot": False, "quotedBot": False}, mm
PY

render --set gateway.channels.mattermost.enabled=true --set gateway.channels.msteams.enabled=true \
  --set 'pack.plugins={mm-thread-context}' > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "both channels + pack plugin"
import json, sys
p = json.load(open(sys.argv[1]))["plugins"]
# Default bundledProviderPlugins enables openai and xai; memory.search (on by default) does not duplicate openai.
assert p["allow"] == ["policy-engine", "artifact-outbox", "document-extract", "mm-thread-context", "openai", "xai", "mattermost", "msteams"], p["allow"]
assert p["load"]["paths"] == ["/axle/plugins-builtin/policy-engine", "/axle/plugins-builtin/artifact-outbox", "/axle/plugins/mm-thread-context"], p["load"]["paths"]
assert p["entries"]["msteams"] == {"enabled": True}
assert p["entries"]["artifact-outbox"] == {"enabled": True, "config": {"enabled": True}}
PY

render > "$out"
extract_base_config "$out" "$cfg"
python3 - "$cfg" <<'PY' || fail "channels off: no plugin entries"
import json, sys
c = json.load(open(sys.argv[1])); p = c["plugins"]
assert "mattermost" not in p["allow"] and "msteams" not in p["allow"], p["allow"]
assert "mattermost" not in p["entries"] and "msteams" not in p["entries"], list(p["entries"])
assert c["channels"]["mattermost"]["enabled"] is False and c["channels"]["msteams"]["enabled"] is False
PY
pass
