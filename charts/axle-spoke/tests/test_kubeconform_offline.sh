#!/usr/bin/env bash
# kubeconform in the chart suite must validate against checked-in schemas.
# Downloading Kubernetes JSON schemas from raw.githubusercontent.com is what
# failed test_hub_chat_filer.sh and test_hub_notes_filer.sh.
source "$(dirname "$0")/lib.sh"

helper="${REPO_DIR}/charts/tests/kubeconform.sh"
schema_dir="${REPO_DIR}/charts/test-fixtures/kubeconform/kubernetes/v1.31.0-standalone-strict"
crd_dir="${REPO_DIR}/charts/test-fixtures/kubeconform/crd-catalog"

[ -f "$helper" ] || fail "missing charts/tests/kubeconform.sh"
[ -f "${REPO_DIR}/charts/test-fixtures/README.md" ] || fail "missing charts/test-fixtures/README.md"
[ -s "${schema_dir}/configmap-v1.json" ] || fail "missing vendored ConfigMap schema"
[ -s "${schema_dir}/deployment-apps-v1.json" ] || fail "missing vendored Deployment schema"
[ -s "${crd_dir}/external-secrets.io/externalsecret_v1.json" ] || fail "missing vendored ExternalSecret schema"
[ -s "${crd_dir}/gateway.networking.k8s.io/httproute_v1.json" ] || fail "missing vendored HTTPRoute schema"

# Chart tests must not fetch schemas or CRDs from GitHub at run time.
if grep -R --include='test_*.sh' --include='lib.sh' --include='kubeconform.sh' -nE \
  'curl .*(raw\.githubusercontent\.com|kubernetes-json-schema|CRDs-catalog|argo-cd/.*/manifests/crds)' \
  "$(dirname "$0")" "${REPO_DIR}/charts/axle-hub/tests" "${REPO_DIR}/charts/axle-argocd-bootstrap/tests" "${REPO_DIR}/charts/tests" \
  | grep -v 'test_kubeconform_offline.sh'; then
  fail "chart tests still download schemas or CRDs from GitHub"
fi
if grep -R --include='test_*.sh' --include='lib.sh' -n 'schema-location .*raw.githubusercontent.com' \
  "$(dirname "$0")" "${REPO_DIR}/charts/axle-hub/tests" "${REPO_DIR}/charts/axle-argocd-bootstrap/tests" \
  | grep -v 'test_kubeconform_offline.sh'; then
  fail "chart tests still point kubeconform at a GitHub schema URL"
fi

if [ -z "${KUBECONFORM}" ]; then
  echo "note: kubeconform not found; offline schema validation skipped"
  pass
  exit 0
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

cat > "$tmp/cm.yaml" <<'EOF'
apiVersion: v1
kind: ConfigMap
metadata:
  name: example
data:
  key: value
EOF

# A dead proxy makes any remaining schema download fail. Local schemas must
# still validate a well-formed ConfigMap, and -strict must still reject an
# unknown field.
if ! HTTPS_PROXY=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 \
  kubeconform_validate -strict -kubernetes-version 1.31.0 "$tmp/cm.yaml"; then
  fail "local ConfigMap schema did not validate offline"
fi

cat > "$tmp/bad.yaml" <<'EOF'
apiVersion: v1
kind: ConfigMap
metadata:
  name: example
data:
  key: value
unknownField: true
EOF
if HTTPS_PROXY=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 \
  kubeconform_validate -strict -kubernetes-version 1.31.0 "$tmp/bad.yaml"; then
  fail "strict kubeconform accepted an unknown ConfigMap field"
fi

pass
