#!/usr/bin/env bash
# Refresh the checked-in Argo CD CRDs and kubeconform schemas used by chart tests.
# Usage: bash charts/tests/refresh-kubeconform-fixtures.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ARGOCD_TAG="v3.6.7"
K8S_VERSION="1.31.0"
K8S_SCHEMA_DIR="${ROOT}/charts/test-fixtures/kubeconform/kubernetes/v${K8S_VERSION}-standalone-strict"
CRD_DIR="${ROOT}/charts/test-fixtures/kubeconform/crd-catalog"
ARGOCD_DIR="${ROOT}/charts/test-fixtures/argocd/${ARGOCD_TAG}"

download() {
  local url=$1 dest=$2
  local attempt=1 wait=2
  mkdir -p "$(dirname "$dest")"
  while :; do
    if curl -fsSL "$url" -o "$dest"; then
      return 0
    fi
    if [ "$attempt" -ge 5 ]; then
      echo "download failed after ${attempt} attempts: ${url}" >&2
      return 1
    fi
    echo "download attempt ${attempt} failed for ${url}, retrying in ${wait}s" >&2
    sleep "$wait"
    wait=$((wait * 2))
    attempt=$((attempt + 1))
  done
}

mkdir -p "$ARGOCD_DIR" "$K8S_SCHEMA_DIR" "$CRD_DIR"

for f in applicationset-crd.yaml appproject-crd.yaml application-crd.yaml; do
  download "https://raw.githubusercontent.com/argoproj/argo-cd/${ARGOCD_TAG}/manifests/crds/${f}" \
    "${ARGOCD_DIR}/${f}"
done

k8s_files=(
  configmap-v1.json
  secret-v1.json
  service-v1.json
  serviceaccount-v1.json
  namespace-v1.json
  persistentvolumeclaim-v1.json
  deployment-apps-v1.json
  job-batch-v1.json
  cronjob-batch-v1.json
  networkpolicy-networking-v1.json
  role-rbac-v1.json
  rolebinding-rbac-v1.json
  clusterrole-rbac-v1.json
  clusterrolebinding-rbac-v1.json
  priorityclass-scheduling-v1.json
  horizontalpodautoscaler-autoscaling-v2.json
  validatingadmissionpolicy-admissionregistration-v1.json
  validatingadmissionpolicybinding-admissionregistration-v1.json
)

for f in "${k8s_files[@]}"; do
  download "https://raw.githubusercontent.com/yannh/kubernetes-json-schema/master/v${K8S_VERSION}-standalone-strict/${f}" \
    "${K8S_SCHEMA_DIR}/${f}"
done

# CRD schemas kubeconform resolves after the Kubernetes default location misses.
crd_files=(
  external-secrets.io/secretstore_v1.json
  external-secrets.io/externalsecret_v1.json
  external-secrets.io/clustersecretstore_v1.json
  gateway.networking.k8s.io/httproute_v1.json
  gateway.networking.k8s.io/gateway_v1.json
  networking.gke.io/healthcheckpolicy_v1.json
  networking.gke.io/gcpbackendpolicy_v1.json
  cert-manager.io/certificate_v1.json
  cert-manager.io/clusterissuer_v1.json
  cilium.io/ciliumnetworkpolicy_v2.json
  gateway.nginx.org/proxysettingspolicy_v1alpha1.json
)

for f in "${crd_files[@]}"; do
  download "https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/${f}" \
    "${CRD_DIR}/${f}"
done

echo "refreshed Argo CD ${ARGOCD_TAG} CRDs and kubeconform schemas for Kubernetes ${K8S_VERSION}"
