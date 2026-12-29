#!/usr/bin/env bash
# Shared kubeconform wrapper for chart tests. Source, do not execute.
#
#   kubeconform_validate [kubeconform arguments...]
#
# Schema lookup uses only the checked-in Kubernetes 1.31.0 strict schemas and,
# when the caller asks for the CRD catalog, the checked-in CRD subset. There is
# no remote fallback. Before kubeconform runs, a guard fails if a rendered kind
# has no vendored schema, unless that CRD is on the committed allowlist of
# kinds that already had no schema. A remaining download is retried with
# backoff. Invalid resources are never retried, so validation stays as strict
# as the flags the caller passed.

_AXLE_CHARTS_TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
_AXLE_REPO_DIR="$(cd "${_AXLE_CHARTS_TESTS_DIR}/../.." && pwd)"
_AXLE_K8S_SCHEMA_LOCATION="${_AXLE_REPO_DIR}/charts/test-fixtures/kubeconform/kubernetes/{{ .NormalizedKubernetesVersion }}-standalone{{ .StrictSuffix }}/{{ .ResourceKind }}{{ .KindSuffix }}.json"
_AXLE_CRD_SCHEMA_LOCATION="${_AXLE_REPO_DIR}/charts/test-fixtures/kubeconform/crd-catalog/{{ .Group }}/{{ .ResourceKind }}_{{ .ResourceAPIVersion }}.json"
AXLE_KUBECONFORM_CACHE="${AXLE_KUBECONFORM_CACHE:-${TMPDIR:-/tmp}/axle-kubeconform-schema-cache}"

_kubeconform_invalid() {
  grep -Eq ' is invalid: |Invalid: [1-9]' "$1"
}

_kubeconform_transient() {
  grep -Eiq 'failed downloading schema|error while downloading schema|could not download schema|connection (refused|reset|timed out)|timeout|timed out|deadline exceeded|tls handshake|tls: |unexpected eof|: eof|no such host|temporary failure|network is unreachable|too many requests|bad gateway|service unavailable|internal server error|HTTP status (429|5[0-9][0-9])' "$1"
}

kubeconform_validate() {
  local bin="${KUBECONFORM:-kubeconform}"
  local attempts=3 wait=${KUBECONFORM_RETRY_BACKOFF:-2} attempt=1 rc log work
  local -a kept=()
  local arg next
  local want_crd=0
  local stdin_file=""
  local has_path=0

  mkdir -p "${AXLE_KUBECONFORM_CACHE}" || return 1
  work=$(mktemp -d)
  log="$work/output.log"

  while [ "$#" -gt 0 ]; do
    arg=$1
    shift
    if [ "$arg" = "-schema-location" ]; then
      if [ "$#" -eq 0 ]; then
        echo "kubeconform_validate: -schema-location needs a value" >&2
        rm -rf "$work"
        return 2
      fi
      next=$1
      shift
      case "$next" in
        default) ;;
        crd-catalog|*datreeio/CRDs-catalog*) want_crd=1 ;;
        *) kept+=(-schema-location "$next") ;;
      esac
      continue
    fi
    kept+=("$arg")
    if [ -e "$arg" ]; then
      has_path=1
    fi
  done

  # Buffer stdin so a retry can re-read a piped render.
  if [ "$has_path" -eq 0 ] && [ ! -t 0 ]; then
    stdin_file="$work/stdin.yaml"
    cat > "$stdin_file"
    kept+=("$stdin_file")
  fi

  local -a cmd=(-cache "${AXLE_KUBECONFORM_CACHE}" -schema-location "${_AXLE_K8S_SCHEMA_LOCATION}")
  if [ "$want_crd" -eq 1 ]; then
    cmd+=(-schema-location "${_AXLE_CRD_SCHEMA_LOCATION}")
  fi
  cmd+=("${kept[@]}")

  local -a guard_args=()
  local i=0
  while [ "$i" -lt "${#kept[@]}" ]; do
    if [ "${kept[$i]}" = "-schema-location" ]; then
      guard_args+=(-schema-location "${kept[$((i + 1))]}")
      i=$((i + 2))
      continue
    fi
    if [ -f "${kept[$i]}" ]; then
      guard_args+=("${kept[$i]}")
    fi
    i=$((i + 1))
  done
  if ! python3 "${_AXLE_CHARTS_TESTS_DIR}/kubeconform_schema_guard.py" "${guard_args[@]}"; then
    rm -rf "$work"
    return 1
  fi

  while :; do
    rc=0
    "$bin" "${cmd[@]}" > "$log" 2>&1 || rc=$?
    if [ "$rc" -eq 0 ]; then
      if [ -s "$log" ]; then cat "$log"; fi
      rm -rf "$work"
      return 0
    fi
    if _kubeconform_invalid "$log"; then
      echo "kubeconform: attempt $attempt of $attempts reported invalid resources (exit $rc), not retried:" >&2
      break
    fi
    if [ -s "$log" ] && ! _kubeconform_transient "$log"; then
      echo "kubeconform: attempt $attempt of $attempts failed (exit $rc), not a schema download failure, not retried:" >&2
      break
    fi
    if [ "$attempt" -ge "$attempts" ]; then
      echo "kubeconform: schema download still failing after $attempts attempts (exit $rc):" >&2
      break
    fi
    echo "kubeconform: attempt $attempt of $attempts failed on a schema download (exit $rc), retrying in ${wait}s" >&2
    sleep "$wait"
    wait=$((wait * 2))
    attempt=$((attempt + 1))
  done
  if [ -s "$log" ]; then cat "$log" >&2; else echo "(kubeconform printed no output)" >&2; fi
  rm -rf "$work"
  return "$rc"
}
