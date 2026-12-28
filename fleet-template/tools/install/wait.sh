#!/usr/bin/env bash
# wait.sh <phase>  Wait for Argo CD Applications to be Synced and Healthy:
#   platform  axle-argocd-bootstrap, axle-platform, external-secrets (then the platform ClusterSecretStore is Ready)
#   core      hub (Control API, ESO stores, realm bootstrap), keycloak, llm-proxy: what hub-keys.sh talks to
#   all       every Application in argocd (also the hub agents and boards, spokes, modules)
# with the argocd CLI of the running server (copied out of the argocd-server pod, so its version matches) in --core
# mode. WAIT_TIMEOUT seconds per phase (default 1800).
. "$(dirname "$0")/lib.sh"
phase="${1:?usage: wait.sh platform|core|all}"
timeout="${WAIT_TIMEOUT:-1800}"
if [ -z "${ARGOCD:-}" ]; then
  ARGOCD="$RUN/argocd"
  [ -x "$ARGOCD" ] || { "$KUBECTL" -n argocd exec deploy/argocd-server -c server -- cat /usr/local/bin/argocd > "$ARGOCD" &&
    chmod +x "$ARGOCD"; } || die "could not copy the argocd CLI out of argocd-server"
fi
"$KUBECTL" config set-context --current --namespace=argocd > /dev/null
case "$phase" in
  platform) apps=(axle-argocd-bootstrap axle-platform external-secrets) ;;
  core) apps=(hub keycloak llm-proxy) ;;
  all)
    deadline=$(( $(date +%s) + 300 ))
    # The ApplicationSets create spoke and module Applications a little after the root settles.
    while :; do
      apps=()
      while IFS= read -r a; do [ -n "$a" ] && apps+=("${a##*/}"); done < <("$KUBECTL" -n argocd get applications.argoproj.io -o name)
      [ "${#apps[@]}" -gt 3 ] || [ "$(date +%s)" -ge "$deadline" ] && break
      sleep 10
    done ;;
  *) die "unknown phase $phase" ;;
esac
log "waiting for ${#apps[@]} Application(s): ${apps[*]}"
# argocd app wait answers PermissionDenied at once for an Application that does not exist yet, which happens while the
# root Application cannot render (U17: an unreadable fleet repository): wait for them to exist, else say why.
start=$(date +%s)
for a in "${apps[@]}"; do
  until "$KUBECTL" -n argocd get "applications.argoproj.io/$a" > /dev/null 2>&1; do
    if [ $(( $(date +%s) - start )) -ge "$timeout" ]; then
      "$KUBECTL" -n argocd get applications.argoproj.io >&2 || true
      root=$("$KUBECTL" -n argocd get applications.argoproj.io/root -o jsonpath='{range .status.conditions[*]}{.type}: {.message}{"\n"}{end}' 2> /dev/null || true)
      die "Application $a was never created within ${timeout}s (phase $phase)${root:+; root Application: $root}"
    fi
    sleep 10
  done
done
# Operations Argo CD will never finish or retry by itself (stale-ops.py says which): terminate the ones still running
# against a superseded revision, request one sync of the ones whose last sync failed.
while read -r action a; do
  # shellcheck disable=SC2015  # third command runs when the && chain is false, including a failing middle command
  [ -n "${a:-}" ] && printf '%s\n' "${apps[@]}" | grep -qx -- "$a" || continue
  case "$action" in
    terminate)
      log "Application $a: operation still running on a superseded revision; terminating it so auto-sync takes the current one"
      "$KUBECTL" -n argocd patch "applications.argoproj.io/$a" --type merge -p '{"status":{"operationState":{"phase":"Terminating"}}}' > /dev/null ||
        die "could not terminate the operation of Application $a" ;;
    sync)
      log "Application $a: last sync failed; requesting one sync"
      "$KUBECTL" -n argocd patch "applications.argoproj.io/$a" --type merge \
        -p '{"operation":{"initiatedBy":{"username":"axle-install"},"sync":{"syncOptions":["ServerSideApply=true"]}}}' > /dev/null ||
        die "could not request a sync of Application $a" ;;
  esac
done < <("$KUBECTL" -n argocd get applications.argoproj.io -o json 2> /dev/null | python3 "$(dirname "$0")/stale-ops.py" || true)
# argocd app wait --health gives up the moment an Application turns Degraded, and a new cluster passes through Degraded
# while certificates, listeners and first syncs settle (U17 destroy proof: the platform wave stopped after 104 s of its
# 1800 s). Wait again until the phase's time is spent; any other failure stops at once.
while :; do
  remaining=$(( timeout - ($(date +%s) - start) )); [ "$remaining" -gt 60 ] || remaining=60
  "$ARGOCD" app wait "${apps[@]}" --core --sync --health --timeout "$remaining" > "$RUN/wait-$phase.log" 2>&1 && break
  if grep -q "health state has transitioned from .* to Degraded" "$RUN/wait-$phase.log" &&
    [ $(( $(date +%s) - start + ${WAIT_RETRY_SECONDS:-20} )) -lt "$timeout" ]; then
    log "an Application turned Degraded while syncing ($(grep -o "application '[^']*'" "$RUN/wait-$phase.log" | head -1)); waiting on"
    sleep "${WAIT_RETRY_SECONDS:-20}"
    continue
  fi
  tail -40 "$RUN/wait-$phase.log" >&2
  "$KUBECTL" -n argocd get applications.argoproj.io >&2 || true
  die "Applications not Synced/Healthy within ${timeout}s (phase $phase)"
done
if [ "$phase" = core ]; then
  # The hub realm bootstrap (Keycloak clients, the Secrets hub-keys.sh and argocd-oidc.sh read) is a Sync hook of the
  # hub Application. If the hub's last sync failed (U17: before its database could be written) the hook never ran,
  # and a Synced/Healthy hub does not sync again by itself: request one sync and wait for it to succeed.
  op() { "$KUBECTL" -n argocd get applications.argoproj.io/hub -o 'jsonpath={.status.operationState.phase}' 2> /dev/null; }
  if [ "$(op)" != Succeeded ]; then
    log "hub's last sync did not succeed ($(op)); syncing it again so the realm bootstrap hook runs"
    "$KUBECTL" -n argocd patch applications.argoproj.io/hub --type merge \
      -p '{"operation":{"initiatedBy":{"username":"axle-install"},"sync":{"syncOptions":["ServerSideApply=true"]}}}' > /dev/null ||
      die "could not request a sync of the hub Application"
    start=$(date +%s)
    until [ "$(op)" = Succeeded ]; do
      case "$(op)" in Failed|Error) die "the hub Application's sync failed again (kubectl -n argocd get application hub)" ;; esac
      [ $(( $(date +%s) - start )) -lt "$timeout" ] || die "the hub Application's sync did not finish within ${timeout}s"
      sleep 10
    done
  fi
fi
if [ "$phase" = platform ]; then
  "$KUBECTL" wait --for=condition=Ready clustersecretstore/axle-platform --timeout=10m > /dev/null 2>&1 ||
    log "ClusterSecretStore axle-platform is not Ready yet (the hub Application renders it; continuing)"
fi
log "phase $phase: Synced and Healthy"
