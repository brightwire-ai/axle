#!/bin/sh
# PostSync schema check (Twenty image, module identity): after the rollout, Twenty's own
# upgrade log must report the instance and every workspace "Up to date" for this image.
# `upgrade:status` infers versions from the migration history in the core schema; it reports
# "Behind" while a restored database and the image disagree, the state in which /healthz
# stays 200 but every /rest/* query fails with "column ... does not exist" (2026-09-21: two
# tenants restored from v2.15.0 dumps under a v2.12.0 image). Exit 0 = schema commissioned.
set -eu
log() { printf '[verify-schema] %s\n' "$*"; }
: "${APP_VERSION:?}"
cd /app/packages/twenty-server
out=$(yarn command:prod upgrade:status 2>&1 | sed 's/\x1b\[[0-9;]*m//g')
s=$(printf '%s\n' "$out" | awk '/^Summary/ { f = 1; print; next } f { if ($0 ~ /^  /) print; else exit }')
[ -n "$s" ] || { printf '%s\n' "$out" | tail -30; log "FAIL no Summary in the upgrade:status output"; exit 1; }
printf '%s\n' "$s" | sed 's/^/[verify-schema] upgrade:status: /'
if printf '%s\n' "$s" | grep -qE '^ *Instance: Up to date' && ! printf '%s\n' "$s" | grep -qE '[1-9][0-9]* (behind|failed)'; then
  log "PASS instance and workspaces up to date for $APP_VERSION"; exit 0
fi
printf '%s\n' "$out" | awk '/^Instance/ { f = 1 } f' | head -60
log "FAIL upgrade log not up to date for $APP_VERSION (restored dump newer than the image, or a failed upgrade step)"; exit 1
