#!/usr/bin/env bash
# AKS reads kube-system/coredns-custom only when CoreDNS restarts, so after the platform chart writes the
# split-horizon key (axle-split-horizon.override: auth.<domain> -> the in-cluster Keycloak, plan unit A9) CoreDNS is
# restarted once per content change (state key coredns), then its log is checked for errors.
. "$(dirname "$0")/lib.sh"
deadline=$(( $(date +%s) + ${COREDNS_WAIT:-600} ))
until "$KUBECTL" -n kube-system get configmap coredns-custom -o 'jsonpath={.data.axle-split-horizon\.override}' > "$RUN/split" 2> /dev/null && [ -s "$RUN/split" ]; do
  [ "$(date +%s)" -lt "$deadline" ] || die "kube-system/coredns-custom has no axle-split-horizon.override (axle-platform edge.splitHorizon)"
  sleep 10
done
want=$(sha < "$RUN/split")
if [ "$(state_get coredns)" = "$want" ]; then
  log "CoreDNS already serves this split-horizon configuration"
  exit 0
fi
"$KUBECTL" -n kube-system rollout restart deployment coredns > /dev/null || die "restarting CoreDNS failed"
"$KUBECTL" -n kube-system rollout status deployment coredns --timeout=5m > /dev/null || die "CoreDNS did not roll out"
if "$KUBECTL" -n kube-system logs deployment/coredns --since=5m 2> /dev/null | grep -i -E 'plugin/(rewrite|errors).*error|Error:' > "$RUN/coredns-errors"; then
  head -5 "$RUN/coredns-errors" >&2
  die "CoreDNS logs errors after the split-horizon change"
fi
state_set coredns "$want"
log "CoreDNS restarted for the split-horizon configuration"
