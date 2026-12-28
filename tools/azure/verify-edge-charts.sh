#!/usr/bin/env bash
# Check the upstream edge controller pins of axle-argocd-bootstrap (plan unit A4): every
# edgeControllers.<x> chart at its pinned version must have the recorded OCI digest. Argo CD's Helm
# source pins by version only, so a re-pushed tag would otherwise go unnoticed. Run before bumping a
# version (update `digest` from the output) and in review.
#
#   tools/azure/verify-edge-charts.sh [values.yaml]
#
# Needs helm (pulls into a temporary directory) and python3 with PyYAML. Exit 1 on any mismatch.
set -euo pipefail
VALUES="${1:-$(cd "$(dirname "$0")/../.." && pwd)/charts/axle-argocd-bootstrap/values.yaml}"
HELM="${HELM:-$(command -v helm)}"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

python3 - "$VALUES" > "$tmp/pins" <<'PY'
import sys, yaml
ec = yaml.safe_load(open(sys.argv[1]))["edgeControllers"]
for key in ("certManager", "albController", "ngf"):
    c = ec[key]
    print(key, c["repoURL"], c["chart"], c["version"], c["digest"])
PY

rc=0
while read -r key repo chart version want; do
  got=$(cd "$tmp" && "$HELM" pull "oci://$repo/$chart" --version "$version" 2>&1 | sed -n 's/^Digest: //p')
  if [ "$got" = "$want" ]; then
    echo "OK   $key $chart $version $got"
  else
    echo "FAIL $key $chart $version: registry digest '${got:-none}', pinned '$want'"; rc=1
  fi
done < "$tmp/pins"
exit $rc
