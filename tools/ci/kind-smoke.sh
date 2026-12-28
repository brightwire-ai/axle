#!/usr/bin/env bash
# Ephemeral in-CI Kubernetes (kind) admission and chart dry-run smoke test.
# Uses only generic example.com placeholders and zero cloud credentials.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

CLUSTER_NAME="axle-kind-smoke"
KEEP_CLUSTER=false
SKIP_CLUSTER_CREATE=false
NAMESPACE="axle-smoke-test"

usage() {
  cat <<'EOF'
Usage: tools/ci/kind-smoke.sh [options]

Options:
  --cluster-name <name>   kind cluster name (default: axle-kind-smoke)
  --keep-cluster          keep the ephemeral kind cluster on exit
  --skip-cluster-create   reuse an existing kind cluster (also skips deletion)
  --namespace <ns>        test namespace or tenant slug (default: axle-smoke-test)
  -h, --help              show this help
EOF
}

while (($# > 0)); do
  case "$1" in
    --cluster-name)
      if (($# < 2)) || [[ -z "$2" ]]; then
        echo "error: --cluster-name requires a non-empty value" >&2
        exit 2
      fi
      CLUSTER_NAME="$2"
      shift 2
      ;;
    --keep-cluster)
      KEEP_CLUSTER=true
      shift
      ;;
    --skip-cluster-create)
      SKIP_CLUSTER_CREATE=true
      shift
      ;;
    --namespace)
      if (($# < 2)) || [[ -z "$2" ]]; then
        echo "error: --namespace requires a non-empty value" >&2
        exit 2
      fi
      NAMESPACE="$2"
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "${NAMESPACE}" == spoke-* ]]; then
  SPOKE_NS="${NAMESPACE}"
  TENANT_SLUG="${NAMESPACE#spoke-}"
else
  SPOKE_NS="spoke-${NAMESPACE}"
  TENANT_SLUG="${NAMESPACE}"
fi

if [[ ! "${TENANT_SLUG}" =~ ^[a-z0-9]([a-z0-9-]{0,55}[a-z0-9])?$ ]]; then
  echo "error: invalid namespace/slug '${NAMESPACE}' (tenant slug '${TENANT_SLUG}' must be a valid DNS label)" >&2
  exit 2
fi

VAP_WAIT_ATTEMPTS="${VAP_WAIT_ATTEMPTS:-15}"
VAP_WAIT_SLEEP_SECONDS="${VAP_WAIT_SLEEP_SECONDS:-2}"
if [[ ! "${VAP_WAIT_ATTEMPTS}" =~ ^[1-9][0-9]*$ ]]; then
  echo "error: VAP_WAIT_ATTEMPTS must be a positive integer, got '${VAP_WAIT_ATTEMPTS}'" >&2
  exit 2
fi
if [[ ! "${VAP_WAIT_SLEEP_SECONDS}" =~ ^[0-9]+$ ]]; then
  echo "error: VAP_WAIT_SLEEP_SECONDS must be a non-negative integer, got '${VAP_WAIT_SLEEP_SECONDS}'" >&2
  exit 2
fi

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "error: required command not found on PATH: $1" >&2
    exit 1
  fi
}

if [[ "${SKIP_CLUSTER_CREATE}" == "false" ]]; then
  require_cmd kind
fi
require_cmd kubectl
require_cmd helm
require_cmd python3

KUBE_CONTEXT="kind-${CLUSTER_NAME}"
TMP_DIR=""
CLUSTER_CREATED=false

cleanup() {
  local rc=$?
  if [[ -n "${TMP_DIR}" && -d "${TMP_DIR}" ]]; then
    rm -rf "${TMP_DIR}"
  fi
  if [[ "${KEEP_CLUSTER}" == "false" && "${SKIP_CLUSTER_CREATE}" == "false" && "${CLUSTER_CREATED}" == "true" ]]; then
    echo "==> Cleaning up ephemeral kind cluster '${CLUSTER_NAME}'" >&2
    kind delete cluster --name "${CLUSTER_NAME}" || true
  fi
  exit "${rc}"
}
trap cleanup EXIT

TMP_DIR="$(mktemp -d)"

filter_yaml_docs() {
  local mode="$1"
  local input_file="$2"
  local output_file="$3"

  python3 - "${mode}" "${input_file}" "${output_file}" <<'PY'
import re
import sys
from pathlib import Path

mode, input_path, output_path = sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3])

CORE_API_VERSIONS = {
    "v1",
    "admissionregistration.k8s.io/v1",
    "apps/v1",
    "autoscaling/v2",
    "batch/v1",
    "coordination.k8s.io/v1",
    "discovery.k8s.io/v1",
    "networking.k8s.io/v1",
    "policy/v1",
    "rbac.authorization.k8s.io/v1",
    "scheduling.k8s.io/v1",
    "storage.k8s.io/v1",
}
VAP_KINDS = {
    "ValidatingAdmissionPolicy",
    "ValidatingAdmissionPolicyBinding",
}


def strip_yaml_scalar(raw: str) -> str:
    value = raw.strip()
    if not value:
        return ""
    if value[0] in ("'", '"'):
        quote = value[0]
        end = value.find(quote, 1)
        return value[1:end] if end != -1 else value.strip(quote)
    return value.split("#", 1)[0].strip()


def split_documents(text: str) -> list[str]:
    docs: list[str] = []
    current: list[str] = []
    for line in text.splitlines(keepends=True):
        if re.match(r"^---(\s*(#.*)?)?$", line):
            if current:
                docs.append("".join(current))
                current = []
            continue
        if re.match(r"^\.\.\.(\s*(#.*)?)?$", line):
            if current:
                docs.append("".join(current))
                current = []
            continue
        current.append(line)
    if current:
        docs.append("".join(current))
    return docs


def extract_top_level(doc: str) -> tuple[str, str]:
    api_version = ""
    kind = ""
    for line in doc.splitlines():
        if line.startswith("apiVersion:"):
            api_version = strip_yaml_scalar(line.split(":", 1)[1])
        elif line.startswith("kind:"):
            kind = strip_yaml_scalar(line.split(":", 1)[1])
    return api_version, kind


kept: list[str] = []
kinds_seen: set[str] = set()
for doc in split_documents(input_path.read_text(encoding="utf-8")):
    api_version, kind = extract_top_level(doc)
    if not api_version or not kind:
        continue
    if mode == "vaps":
        if kind in VAP_KINDS:
            kept.append(doc.strip())
            kinds_seen.add(kind)
    elif mode == "core":
        if api_version in CORE_API_VERSIONS:
            kept.append(doc.strip())
            kinds_seen.add(kind)
    else:
        raise SystemExit(f"unknown filter mode: {mode}")

if mode == "vaps" and not VAP_KINDS.issubset(kinds_seen):
    missing = sorted(VAP_KINDS - kinds_seen)
    raise SystemExit(f"expected both VAP kinds in {input_path}, missing: {missing}")

if not kept:
    raise SystemExit(f"no matching documents extracted (mode={mode}) from {input_path}")

output_path.write_text("---\n" + "\n---\n".join(kept) + "\n", encoding="utf-8")
PY
}

echo "==> Step 1: Preparing ephemeral kind cluster '${CLUSTER_NAME}' and namespace '${SPOKE_NS}'"
if [[ "${SKIP_CLUSTER_CREATE}" == "false" ]]; then
  CLUSTER_CREATED=true
  kind create cluster --name "${CLUSTER_NAME}" --wait 120s
fi

kubectl --context "${KUBE_CONTEXT}" wait --for=condition=Ready nodes --all --timeout=120s

cat >"${TMP_DIR}/namespace.yaml" <<EOF
apiVersion: v1
kind: Namespace
metadata:
  name: ${SPOKE_NS}
  labels:
    axle.dev/tenant: "${TENANT_SLUG}"
    axle.dev/profile: standard
    axle.dev/managed-by: argo
EOF
kubectl --context "${KUBE_CONTEXT}" apply -f "${TMP_DIR}/namespace.yaml"

echo "==> Step 2: Rendering charts/axle-platform and applying ValidatingAdmissionPolicies"
helm template axle-platform "${REPO_ROOT}/charts/axle-platform" \
  --set edge.domain=example.com \
  >"${TMP_DIR}/platform.yaml"

filter_yaml_docs vaps "${TMP_DIR}/platform.yaml" "${TMP_DIR}/vaps.yaml"
kubectl --context "${KUBE_CONTEXT}" apply -f "${TMP_DIR}/vaps.yaml"
kubectl --context "${KUBE_CONTEXT}" get validatingadmissionpolicy,validatingadmissionpolicybinding >/dev/null

echo "==> Step 3: Verifying live admission enforcement in '${SPOKE_NS}'"
cat >"${TMP_DIR}/pod-unpinned.yaml" <<EOF
apiVersion: v1
kind: Pod
metadata:
  name: smoke-unpinned-pod
  namespace: ${SPOKE_NS}
spec:
  automountServiceAccountToken: false
  containers:
    - name: app
      image: nginx:latest
      securityContext:
        allowPrivilegeEscalation: false
        privileged: false
        runAsNonRoot: true
        readOnlyRootFilesystem: true
      resources:
        requests:
          cpu: 50m
          memory: 64Mi
        limits:
          cpu: 100m
          memory: 128Mi
EOF

vap_rejected=false
last_rc=0
for ((attempt = 1; attempt <= VAP_WAIT_ATTEMPTS; attempt++)); do
  if kubectl --context "${KUBE_CONTEXT}" apply --dry-run=server -n "${SPOKE_NS}" -f "${TMP_DIR}/pod-unpinned.yaml" >"${TMP_DIR}/neg.out" 2>&1; then
    last_rc=0
  else
    last_rc=$?
    if grep -qE 'axle-image-digest-pinned|axle:' "${TMP_DIR}/neg.out"; then
      vap_rejected=true
      break
    fi
  fi
  if ((attempt < VAP_WAIT_ATTEMPTS && VAP_WAIT_SLEEP_SECONDS > 0)); then
    sleep "${VAP_WAIT_SLEEP_SECONDS}"
  fi
done

if [[ "${vap_rejected}" != "true" ]]; then
  if ((last_rc == 0)); then
    echo "FAIL: unpinned image pod (nginx:latest) was unexpectedly accepted by admission after ${VAP_WAIT_ATTEMPTS} attempt(s)" >&2
  else
    echo "FAIL: unpinned image pod failed with an unexpected non-VAP error (expected axle-image-digest-pinned or axle: denial) after ${VAP_WAIT_ATTEMPTS} attempt(s)" >&2
  fi
  cat "${TMP_DIR}/neg.out" >&2
  exit 1
fi
echo "PASS: unpinned image pod (nginx:latest) rejected by admission:"
cat "${TMP_DIR}/neg.out"

cat >"${TMP_DIR}/pod-pinned.yaml" <<EOF
apiVersion: v1
kind: Pod
metadata:
  name: smoke-pinned-pod
  namespace: ${SPOKE_NS}
spec:
  automountServiceAccountToken: false
  containers:
    - name: app
      image: ghcr.io/example/app@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
      securityContext:
        allowPrivilegeEscalation: false
        privileged: false
        runAsNonRoot: true
        readOnlyRootFilesystem: true
      resources:
        requests:
          cpu: 50m
          memory: 64Mi
        limits:
          cpu: 100m
          memory: 128Mi
EOF

kubectl --context "${KUBE_CONTEXT}" apply --dry-run=server -n "${SPOKE_NS}" -f "${TMP_DIR}/pod-pinned.yaml"
echo "PASS: digest-pinned compliant pod accepted by admission"

echo "==> Step 4: Rendering charts/axle-hub and charts/axle-spoke and validating core manifests"
helm template axle-hub "${REPO_ROOT}/charts/axle-hub" \
  --set gcp.projectId=example-project \
  --set gcp.cluster.name=example-cluster \
  --set gcp.cluster.location=example-region \
  --set domain=example.com \
  >"${TMP_DIR}/hub.yaml"
filter_yaml_docs core "${TMP_DIR}/hub.yaml" "${TMP_DIR}/hub-core.yaml"
kubectl --context "${KUBE_CONTEXT}" apply --dry-run=client -f "${TMP_DIR}/hub-core.yaml"

helm template axle-spoke "${REPO_ROOT}/charts/axle-spoke" \
  --set tenant.slug=example \
  --set tenant.hostname=example.spokes.example.com \
  --set platform.keycloak.url=https://auth.example.com \
  >"${TMP_DIR}/spoke.yaml"
filter_yaml_docs core "${TMP_DIR}/spoke.yaml" "${TMP_DIR}/spoke-core.yaml"
kubectl --context "${KUBE_CONTEXT}" apply --dry-run=client -f "${TMP_DIR}/spoke-core.yaml"

echo "PASS: kind smoke checks succeeded"
