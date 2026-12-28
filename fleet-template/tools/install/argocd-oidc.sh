#!/usr/bin/env bash
# Argo CD's Keycloak client secret: the hub realm bootstrap writes Secret platform/keycloak-client-argocd (key
# clientSecret); Argo CD reads oidc.keycloak.clientSecret of argocd-secret. Copied only when it differs, then
# argocd-server is restarted; an equal value changes nothing. Waits up to OIDC_WAIT seconds (default 900) for the
# realm bootstrap.
. "$(dirname "$0")/lib.sh"
deadline=$(( $(date +%s) + ${OIDC_WAIT:-900} ))
until "$KUBECTL" -n platform get secret keycloak-client-argocd -o 'jsonpath={.data.clientSecret}' > "$RUN/oidc.b64" 2> /dev/null && [ -s "$RUN/oidc.b64" ]; do
  [ "$(date +%s)" -lt "$deadline" ] || die "Secret platform/keycloak-client-argocd has no clientSecret (hub realm bootstrap, hubRealm.clients argocd)"
  sleep 15
done
"$KUBECTL" -n argocd get secret argocd-secret -o 'jsonpath={.data.oidc\.keycloak\.clientSecret}' > "$RUN/oidc-current.b64" 2> /dev/null || : > "$RUN/oidc-current.b64"
if cmp -s "$RUN/oidc.b64" "$RUN/oidc-current.b64"; then
  log "argocd-secret already carries the Keycloak client secret"
  rm -f "$RUN/oidc.b64" "$RUN/oidc-current.b64"
  exit 0
fi
printf '{"data":{"oidc.keycloak.clientSecret":"%s"}}' "$(cat "$RUN/oidc.b64")" > "$RUN/oidc-patch.json"
rm -f "$RUN/oidc.b64" "$RUN/oidc-current.b64"
"$KUBECTL" -n argocd patch secret argocd-secret --type merge --patch-file "$RUN/oidc-patch.json" > /dev/null || die "patching argocd-secret failed"
rm -f "$RUN/oidc-patch.json"
"$KUBECTL" -n argocd rollout restart deploy/argocd-server > /dev/null
"$KUBECTL" -n argocd rollout status deploy/argocd-server --timeout=5m > /dev/null || die "argocd-server did not roll out"
log "Argo CD signs in through Keycloak (client secret copied)"
