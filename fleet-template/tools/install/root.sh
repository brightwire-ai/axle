#!/usr/bin/env bash
# Apply the root Application, rendered from the bootstrap chart with the fleet's values (the object the chart owns
# afterwards; runbook argocd-bootstrap step 3). Server-side apply: unchanged on a re-run.
. "$(dirname "$0")/lib.sh"
bootstrap=$(chart axle-argocd-bootstrap "$(pin axle.charts.axle-argocd-bootstrap)")
"$HELM" template axle-argocd-bootstrap "$bootstrap" -n argocd -f "$FLEET/bootstrap/values/axle-argocd-bootstrap.yaml" \
  --show-only templates/application-root.yaml > "$RUN/root.yaml" || die "rendering the root Application failed"
"$KUBECTL" apply --server-side --field-manager=axle-install -f "$RUN/root.yaml" > /dev/null || die "applying the root Application failed"
log "root Application applied"
