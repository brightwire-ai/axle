#!/usr/bin/env bash
# gateway-quiet.sh: do not roll a gateway while an agent turn is in flight.
#
# A fleet pin (pack image, chartVersion, sidecar/browser digest) restarts the tenant's gateway pod. The
# gateway drains in-flight turns for ~315s, but OpenClaw refuses every new enqueue during the drain
# (GatewayDrainingError), so a turn that calls sessions_spawn, the browser or a tool mid-drain fails and
# the person gets "I hit a snag" instead of an answer. Run this before merging a pin and only merge on
# exit 0. Reads the gateway container log through the KUBECONFIG already in the environment.
#
#   tools/gateway-quiet.sh <slug|hub>                 # exit 0 quiet, 1 busy, 2 usage or kubectl error
#   tools/gateway-quiet.sh <slug|hub> --wait          # poll every 30s until quiet (default timeout 900s)
#   tools/gateway-quiet.sh <slug|hub> --minutes 5 --timeout 1800
#
# "Quiet" = no model request started and no tool call made in the last N minutes (default 3). The hub
# gateway lives in namespace `hub`; a tenant gateway in `spoke-<slug>`. Nothing secret is printed.
set -euo pipefail
usage() { sed -n '2,15p' "$0" >&2; exit 2; }
target=${1:-}; [ -n "$target" ] || usage; shift
WAIT=0; MINUTES=3; TIMEOUT=900
while [ $# -gt 0 ]; do
  case "$1" in
    --wait) WAIT=1 ;;
    --minutes) MINUTES=${2:?}; shift ;;
    --timeout) TIMEOUT=${2:?}; shift ;;
    *) usage ;;
  esac
  shift
done
case "$target" in
  hub) ns=hub ;;
  spoke-*) ns=$target ;;
  *) ns="spoke-$target" ;;
esac
count_activity() {
  kubectl logs -n "$ns" deploy/gateway -c gateway --since="${MINUTES}m" 2>/dev/null \
    | grep -c -E '\[model-fetch\] start|before_tool_call session=|agent turn milestone' || true
}
last_turn() {
  kubectl logs -n "$ns" deploy/gateway -c gateway --since=60m 2>/dev/null \
    | grep -E 'agent turn milestone|run .* ended with stopReason' | tail -1 | cut -c1-120
}
if ! kubectl get deploy/gateway -n "$ns" >/dev/null 2>&1; then
  echo "gateway-quiet: no deploy/gateway in namespace $ns (KUBECONFIG=${KUBECONFIG:-default})" >&2; exit 2
fi
deadline=$(( $(date +%s) + TIMEOUT ))
while :; do
  n=$(count_activity)
  if [ "$n" = "0" ]; then
    echo "gateway-quiet: $ns quiet (no model or tool activity in the last ${MINUTES}m); last: $(last_turn)"
    exit 0
  fi
  echo "gateway-quiet: $ns busy ($n model/tool events in the last ${MINUTES}m) at $(date -u +%H:%M:%SZ)"
  if [ "$WAIT" != "1" ] || [ "$(date +%s)" -ge "$deadline" ]; then exit 1; fi
  sleep 30
done
