#!/usr/bin/env bash
# Argo CD repository Secrets, never committed and never in last-applied-configuration (server-side apply):
#   repo-fleet        this repository through the GitHub App in the admin vault (admin--GITHUB-APP-{ID,INSTALL-ID,
#                     PRIVATE-KEY}); re-applied each run, so a rotated App key is picked up and an unchanged one is a no-op
#   repo-axle-charts  the ACR (Helm OCI) with a first ACR refresh token; created only when absent, because the
#                     bootstrap chart's registry credential refresher owns its password afterwards
. "$(dirname "$0")/lib.sh"
admin=$(meta adminVault) acr=$(meta acrLoginServer)
url=$(value bootstrap/values/axle-argocd-bootstrap.yaml fleet.repoURL)
for k in ID INSTALL-ID PRIVATE-KEY; do
  kv_to_file "$admin" "admin--GITHUB-APP-$k" "$RUN/gh-$k" ||
    die "admin vault $admin has no admin--GITHUB-APP-$k (the GitHub App Argo CD reads $url with; a hub admin step)"
done
"$KUBECTL" -n argocd create secret generic repo-fleet --type Opaque --dry-run=client -o yaml \
  --from-literal=type=git --from-literal=url="$url" \
  --from-file=githubAppID="$RUN/gh-ID" --from-file=githubAppInstallationID="$RUN/gh-INSTALL-ID" \
  --from-file=githubAppPrivateKey="$RUN/gh-PRIVATE-KEY" > "$RUN/repo-fleet.yaml"
rm -f "$RUN"/gh-*
"$KUBECTL" label --local -f "$RUN/repo-fleet.yaml" argocd.argoproj.io/secret-type=repository -o yaml > "$RUN/repo-fleet.labelled.yaml"
"$KUBECTL" apply --server-side --field-manager=axle-install --force-conflicts -f "$RUN/repo-fleet.labelled.yaml" > /dev/null ||
  die "applying Secret argocd/repo-fleet failed"
rm -f "$RUN/repo-fleet.yaml" "$RUN/repo-fleet.labelled.yaml"
if "$KUBECTL" -n argocd get secret repo-axle-charts > /dev/null 2>&1; then
  log "repo-axle-charts present (the registry credential refresher keeps its password)"
else
  "$AZ" acr login --name "${acr%%.*}" --expose-token --query accessToken -o tsv 2> /dev/null |
    write_private "$RUN/acr-token" ||
    die "az acr login --expose-token failed for $acr"
  "$KUBECTL" -n argocd create secret generic repo-axle-charts --dry-run=client -o yaml \
    --from-literal=type=helm --from-literal=name=axle-charts --from-literal=url="$acr/axle/charts" \
    --from-literal=enableOCI=true --from-literal=username=00000000-0000-0000-0000-000000000000 \
    --from-file=password="$RUN/acr-token" > "$RUN/repo-charts.yaml"
  "$KUBECTL" label --local -f "$RUN/repo-charts.yaml" argocd.argoproj.io/secret-type=repository -o yaml > "$RUN/repo-charts.labelled.yaml"
  if ! "$KUBECTL" apply --server-side --field-manager=axle-install -f "$RUN/repo-charts.labelled.yaml" > /dev/null; then
    rm -f "$RUN/acr-token" "$RUN/repo-charts.yaml" "$RUN/repo-charts.labelled.yaml"
    die "creating Secret argocd/repo-axle-charts failed"
  fi
  rm -f "$RUN/acr-token" "$RUN/repo-charts.yaml" "$RUN/repo-charts.labelled.yaml"
  log "repo-axle-charts created with a first ACR token"
fi
log "repository Secrets in place for $url and $acr/axle/charts"
