#!/usr/bin/env bash
# Mint the random platform secrets the fleet's charts read (tools/migrate/mint-platform-secrets.sh --provider azure),
# with the hub, hub-agents and hub-boards charts rendered from the fleet values so a new chart secret is classified
# rather than missed. The table goes to the job summary; Terraform-owned or unclassified gaps stop the install.
. "$(dirname "$0")/lib.sh"
MINT="${MINT:-$AXLE/tools/migrate/mint-platform-secrets.sh}"
hub=$(chart axle-hub "$(pin axle.charts.axle-hub)")
spoke=$(chart axle-spoke "$(pin axle.charts.axle-spoke)")
boards=$(chart module-planka "$(pin modules.planka)")
"$HELM" template hub "$hub" -n platform -f "$FLEET/hub/values.yaml" -f "$FLEET/policies/tool-policies/default.yaml" > "$RUN/render-hub.yaml" ||
  die "helm template axle-hub with hub/values.yaml failed"
"$HELM" template hub-agents "$spoke" -n hub -f "$FLEET/hub/agents-values.yaml" -f "$FLEET/hub/pulse-values.yaml" > "$RUN/render-hub-agents.yaml" ||
  die "helm template axle-spoke with hub/agents-values.yaml failed"
"$HELM" template hub-boards "$boards" -n hub -f "$FLEET/bootstrap/values/hub-boards.yaml" --set tenant.slug=hub --set module.enabled=true \
  > "$RUN/render-hub-boards.yaml" || die "helm template module-planka with bootstrap/values/hub-boards.yaml failed"
rc=0
AXLE_AZURE_PREFIX=$(meta namePrefix) MIGRATE_HOME="$RUN/migrate" bash "$MINT" --provider azure \
  --render "$RUN/render-hub.yaml" --render "$RUN/render-hub-agents.yaml" --render "$RUN/render-hub-boards.yaml" \
  --report "$RUN/platform-secrets.md" || rc=$?
{ echo "### Platform secrets"; echo; cat "$RUN/platform-secrets.md"; echo; } | summary
case "$rc" in
  0) log "platform secrets in place" ;;
  3) die "Terraform-owned platform secrets are missing (finish terraform apply; table in the job summary)" ;;
  4) die "a chart reads a platform secret mint-platform-secrets.sh does not classify (table in the job summary)" ;;
  5) die "the Control API's GitHub App is missing: write platform--control-api--GITHUB-APP-{ID,INSTALL-ID,PRIVATE-KEY} to the platform vault (tools/install/README.md)" ;;
  *) die "mint-platform-secrets.sh failed ($rc)" ;;
esac
