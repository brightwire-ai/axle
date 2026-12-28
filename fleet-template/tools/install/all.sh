#!/usr/bin/env bash
# all.sh [<conformance check>...]  Every install step in the order of .github/workflows/install.yml (a test keeps the
# two equal), for a runner that is already signed in to Azure: the Axle repository's ephemeral install test runs the
# generated fleet's install this way, as its own CI identity. The report commit is left to the caller.
. "$(dirname "$0")/lib.sh"
here="$(dirname "$0")"
STEPS=(credentials.sh import.sh secrets.sh argocd.sh repo-secrets.sh root.sh "wait.sh platform" coredns.sh platform-sql.sh
       litellm-keys.sh "wait.sh core" models.sh hub-keys.sh tenants.sh argocd-oidc.sh "wait.sh all")
for s in "${STEPS[@]}"; do
  log "== $s"
  read -r -a cmd <<< "$s"
  bash "$here/${cmd[0]}" "${cmd[@]:1}"
done
log "== conformance.sh $*"
bash "$here/conformance.sh" "$@"
