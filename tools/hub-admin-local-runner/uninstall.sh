#!/bin/bash
# Stop and remove the HAR-D1 wake adapter. The interim watcher keeps running.
set -euo pipefail
LABEL=ai.brightwire.hub-admin-wake-claude
launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null || true
rm -f "$HOME/Library/LaunchAgents/${LABEL}.plist"
echo "Stopped and removed ${LABEL}. State and logs kept:"
echo "  $HOME/Library/Application Support/hub-admin-wake-claude"
echo "  $HOME/Library/Logs/hub-admin-wake-claude.log"
