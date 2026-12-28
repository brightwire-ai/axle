#!/bin/bash
# Install the HAR-D1 Claude Code wake adapter as a user LaunchAgent (macOS).
# --retire-interim also stops the interim hub-admin-watcher this replaces. Requires Axle MCP to be
# authenticated in Claude Code first (`claude mcp list` shows axle Connected).
set -euo pipefail
LABEL=ai.brightwire.hub-admin-wake-claude
SRC="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME/Library/Application Support/hub-admin-wake-claude"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
PYTHON="${PYTHON:-$(command -v python3)}"

mkdir -p "$DEST" "$HOME/Library/Logs" "$HOME/Library/LaunchAgents"
install -m 0755 "$SRC/wake_claude.py" "$DEST/wake_claude.py"
# Axle MCP URL is environment input: reuse the attended `claude mcp` registration unless overridden.
AXLE_MCP_URL="${AXLE_MCP_URL:-$(claude mcp get axle 2>/dev/null | sed -n 's/^ *URL: *//p' | head -1)}"
case "$AXLE_MCP_URL" in https://*) ;; *) echo "AXLE_MCP_URL unset and no 'axle' server in claude mcp; authenticate Axle MCP first" >&2; exit 1;; esac
sed "s#__AXLE_MCP_URL__#${AXLE_MCP_URL}#" "$SRC/mcp-axle.json.template" > "$DEST/mcp-axle.json"
chmod 0644 "$DEST/mcp-axle.json"
[ -f "$DEST/config.json" ] || install -m 0644 "$SRC/config.example.json" "$DEST/config.json"
"$PYTHON" "$DEST/wake_claude.py" --check-config >/dev/null

# Migrate from the interim watcher: Mattermost URL, team, channels and its search cursor,
# so the first poll neither re-wakes on old mentions nor misses new ones.
"$PYTHON" - "$DEST" "$HOME/Library/Application Support/hub-admin-watcher" <<'PY'
import json, sys, pathlib
dest, legacy = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
def load(p):
    try:
        return json.loads(p.read_text())
    except (OSError, ValueError):
        return {}
cfg, old_cfg = load(dest / "config.json"), load(legacy / "config.json")
for key in ("mm_base", "team", "channels"):
    if not cfg.get(key) and old_cfg.get(key):
        cfg[key] = old_cfg[key]
(dest / "config.json").write_text(json.dumps(cfg, indent=2) + "\n")
state, old_state = load(dest / "state.json"), load(legacy / "state.json")
if not state.get("since_ms") and old_state.get("since_ms"):
    state["since_ms"] = int(old_state["since_ms"])
(dest / "state.json").write_text(json.dumps(state, indent=2, sort_keys=True) + "\n")
print(f"config: mm_base={'set' if cfg.get('mm_base') else 'UNSET'} team={cfg.get('team')} channels={len(cfg.get('channels') or [])}; cursor={'imported' if state.get('since_ms') else 'fresh'}")
PY
"$PYTHON" "$DEST/wake_claude.py" --check-config >/dev/null

sed -e "s#__HOME__#$HOME#g" -e "s#__PYTHON__#$PYTHON#g" \
  "$SRC/launchd/${LABEL}.plist.template" > "$PLIST"
plutil -lint "$PLIST" >/dev/null
launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
if [ "${1:-}" = "--retire-interim" ]; then
  launchctl bootout "gui/$(id -u)/ai.brightwire.hub-admin-watcher" 2>/dev/null || true
  LEGACY_PLIST="$HOME/Library/LaunchAgents/ai.brightwire.hub-admin-watcher.plist"
  [ -f "$LEGACY_PLIST" ] && mv "$LEGACY_PLIST" "$LEGACY_PLIST.disabled"
  echo "Interim watcher stopped; plist kept as ${LEGACY_PLIST}.disabled (restore: rename it back and launchctl bootstrap)."
fi
echo "Installed ${LABEL}. Log: ~/Library/Logs/hub-admin-wake-claude.log"
echo "Rollback: $SRC/uninstall.sh"
