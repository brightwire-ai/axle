#!/usr/bin/env bash
# Install or upgrade Argo CD from the upstream chart (versions.yaml upstream.argo-cd) with the bootstrap chart's
# argocd-values.yaml and the fleet's bootstrap/values/argocd-overrides.yaml. Skipped when the chart version and both
# value files are what the last run installed and the release is deployed (state key argocd).
. "$(dirname "$0")/lib.sh"
version=$(pin upstream.argo-cd)
bootstrap=$(chart axle-argocd-bootstrap "$(pin axle.charts.axle-argocd-bootstrap)")
[ -f "$bootstrap/argocd-values.yaml" ] || die "axle-argocd-bootstrap has no argocd-values.yaml"
want=$( { echo "$version"; cat "$bootstrap/argocd-values.yaml" "$FLEET/bootstrap/values/argocd-overrides.yaml"; } | sha)
status=$("$HELM" -n argocd status argocd -o json 2> /dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["info"]["status"])' 2> /dev/null || true)
if [ "$status" = deployed ] && [ "$(state_get argocd)" = "$want" ]; then
  log "argo-cd $version already installed with these values"
  exit 0
fi
"$HELM" repo add argo https://argoproj.github.io/argo-helm --force-update > /dev/null
"$HELM" upgrade --install argocd argo/argo-cd --version "$version" --namespace argocd --create-namespace \
  -f "$bootstrap/argocd-values.yaml" -f "$FLEET/bootstrap/values/argocd-overrides.yaml" --wait --timeout 10m > /dev/null ||
  die "helm upgrade --install argo-cd $version failed"
"$KUBECTL" -n argocd rollout status deploy/argocd-server --timeout=5m > /dev/null || die "argocd-server did not roll out"
state_set argocd "$want"
log "argo-cd $version installed"
