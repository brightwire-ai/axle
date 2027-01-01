#!/usr/bin/env bash
# A rendered kind with no vendored schema must fail the chart test, even when
# the caller passes -ignore-missing-schemas. CRDs that previously had no schema
# stay on the committed allowlist and may still be skipped.
source "$(dirname "$0")/lib.sh"

allowlist="${REPO_DIR}/charts/test-fixtures/kubeconform/missing-schema-allowlist.txt"
[ -f "$allowlist" ] || fail "missing charts/test-fixtures/kubeconform/missing-schema-allowlist.txt"

if [ -z "${KUBECONFORM}" ]; then
  echo "note: kubeconform not found; schema guard skipped"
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
kubeconform_validate -strict -ignore-missing-schemas -kubernetes-version 1.31.0 "$tmp/cm.yaml" \
  || fail "guard rejected a ConfigMap that has a vendored schema"

cat > "$tmp/widget.yaml" <<'EOF'
apiVersion: example.com/v1
kind: Widget
metadata:
  name: example
spec:
  size: 1
EOF
if kubeconform_validate -strict -ignore-missing-schemas -kubernetes-version 1.31.0 "$tmp/widget.yaml"; then
  fail "guard skipped a kind with no vendored schema"
fi

# ClusterSecretStore previously had no schema in the hub tests, which never
# loaded the CRD catalog. It stays skippable only while it is allowlisted.
grep -qx 'external-secrets.io/v1 ClusterSecretStore' "$allowlist" \
  || fail "allowlist must name ClusterSecretStore"
cat > "$tmp/css.yaml" <<'EOF'
apiVersion: external-secrets.io/v1
kind: ClusterSecretStore
metadata:
  name: example
spec:
  provider:
    gcpsm:
      projectID: example-project
EOF
kubeconform_validate -strict -ignore-missing-schemas -kubernetes-version 1.31.0 "$tmp/css.yaml" \
  || fail "allowlisted ClusterSecretStore was rejected"

pass
