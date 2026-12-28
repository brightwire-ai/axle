#!/bin/sh
# Starts headless Chromium with DevTools on 127.0.0.1:${BROWSER_CDP_PORT}. Only
# containers in the same pod (the gateway) can reach it; there is no Service.
#
# BROWSER_PROXY_SERVER  http://host:port for every page request (the tenant egress
#                       proxy's browse port). Required: the pod has no direct route
#                       to the internet, so a browser without it could not load pages.
# BROWSER_CDP_PORT      DevTools port (default 9222).
# BROWSER_EXTRA_ARGS    extra Chromium flags, space-separated.
set -eu
port="${BROWSER_CDP_PORT:-9222}"
if [ -z "${BROWSER_PROXY_SERVER:-}" ]; then
  echo "axle-browser: BROWSER_PROXY_SERVER is required (the tenant egress proxy browse port)" >&2
  exit 64
fi
profile="${TMPDIR:-/tmp}/profile"
mkdir -p "$profile"
# A container restart keeps the emptyDir: drop the lock of the previous Chromium.
rm -f "$profile"/Singleton*
# --no-sandbox: the sandbox needs user namespaces or SYS_ADMIN, neither is granted
#   (Autopilot, restricted pod security); the container boundary is the sandbox.
# --proxy-bypass-list=<-loopback>: loopback also goes to the proxy, which refuses it,
#   so a page cannot reach the gateway's own ports on 127.0.0.1.
# Background services (sync, updates, safe-browsing downloads, metrics) are off:
#   they would only produce proxy denials.
# shellcheck disable=SC2086
exec chromium \
  --headless=new \
  --no-sandbox \
  --disable-gpu \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port="$port" \
  --user-data-dir="$profile" \
  --proxy-server="$BROWSER_PROXY_SERVER" \
  --proxy-bypass-list='<-loopback>' \
  --no-first-run \
  --no-default-browser-check \
  --disable-background-networking \
  --disable-component-update \
  --disable-sync \
  --disable-breakpad \
  --disable-domain-reliability \
  --metrics-recording-only \
  --password-store=basic \
  --use-mock-keychain \
  --window-size=1440,900 \
  ${BROWSER_EXTRA_ARGS:-} \
  about:blank
