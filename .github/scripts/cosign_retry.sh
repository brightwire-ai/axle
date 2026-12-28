#!/usr/bin/env bash
# Wrap `cosign sign` and `cosign attest` with bounded exponential-backoff retry on
# transient Rekor/network/5xx errors and fail-closed verification on Rekor HTTP 409
# `createLogEntryConflict` (#2262, #2643).
#
# Usage:
#   bash .github/scripts/cosign_retry.sh sign [cosign-sign-args...] <repo>@sha256:<hex>
#   bash .github/scripts/cosign_retry.sh attest [cosign-attest-args...] <repo>@sha256:<hex>
#
# All flags are passed verbatim to `cosign sign` / `cosign attest` (Rekor uploads are
# never disabled). On Rekor HTTP 409 `createLogEntryConflict` ("an equivalent entry
# already exists in the transparency log"), 409 is NEVER blindly treated as success:
# the helper runs `cosign verify` (for sign) or `cosign verify-attestation --type <type>`
# (for attest) on the exact digest(s) using the matching key (or VERIFY_KEY / certificate
# identity+issuer flags) and succeeds ONLY if verification succeeds on that exact digest.
# If verification fails (e.g. cosign's internal HTTP retry hit 409 before pushing the
# OCI referrer bundle), it retries within the bounded attempt budget and fails closed
# (non-zero exit) if signing and verification do not succeed.
#
# Environment variables:
#   COSIGN_BIN             cosign binary (default: cosign)
#   COSIGN_RETRY_ATTEMPTS  max sign/attest attempts, integer >= 1 (default: 8)
#   COSIGN_RETRY_DELAY     initial backoff seconds, integer >= 0 (default: 5; doubles)
#   COSIGN_RETRY_MAX_DELAY max backoff cap seconds, integer >= 0 (default: 60)
#   COSIGN_VERIFY_ATTEMPTS max verify attempts on 409, integer >= 1 (default: 3)
#   COSIGN_VERIFY_DELAY    initial verify backoff seconds, integer >= 0 (default: 2)
#   VERIFY_KEY             optional verification key override (default: --key value)
#   COSIGN_VERIFY_FLAGS    optional whitespace-separated flags for verify on 409
set -euo pipefail

is_pos_int() { [[ "$1" =~ ^[1-9][0-9]*$ ]]; }
is_nonneg_int() { [[ "$1" =~ ^[0-9]+$ ]]; }

mode="${1:-}"
case "$mode" in
  sign|attest) shift ;;
  -h|--help)
    sed -n '2,28p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
  *)
    echo "cosign_retry: expected 'sign' or 'attest' (got '${mode:-empty}')" >&2
    exit 2
    ;;
esac

cosign_bin="${COSIGN_BIN:-cosign}"
max_attempts="${COSIGN_RETRY_ATTEMPTS:-8}"
retry_delay="${COSIGN_RETRY_DELAY:-5}"
max_delay="${COSIGN_RETRY_MAX_DELAY:-60}"
verify_attempts="${COSIGN_VERIFY_ATTEMPTS:-3}"
verify_delay="${COSIGN_VERIFY_DELAY:-2}"

is_pos_int "$max_attempts" || { echo "cosign_retry: COSIGN_RETRY_ATTEMPTS must be >= 1 (got '$max_attempts')" >&2; exit 2; }
is_nonneg_int "$retry_delay" || { echo "cosign_retry: COSIGN_RETRY_DELAY must be >= 0 (got '$retry_delay')" >&2; exit 2; }
is_nonneg_int "$max_delay" || { echo "cosign_retry: COSIGN_RETRY_MAX_DELAY must be >= 0 (got '$max_delay')" >&2; exit 2; }
is_pos_int "$verify_attempts" || { echo "cosign_retry: COSIGN_VERIFY_ATTEMPTS must be >= 1 (got '$verify_attempts')" >&2; exit 2; }
is_nonneg_int "$verify_delay" || { echo "cosign_retry: COSIGN_VERIFY_DELAY must be >= 0 (got '$verify_delay')" >&2; exit 2; }

command -v "$cosign_bin" > /dev/null 2>&1 || {
  echo "cosign_retry: $cosign_bin not found on PATH" >&2
  exit 127
}

sign_key=""
attest_type=""
rekor_url=""
trusted_root=""
allow_http=0
allow_insecure=0
targets=()

parse_args() {
  local end_flags=0 arg
  while [ "$#" -gt 0 ]; do
    arg="$1"
    shift
    if [ "$end_flags" -eq 1 ]; then
      targets+=("$arg")
      continue
    fi
    case "$arg" in
      --)
        end_flags=1
        ;;
      --key)
        [ "$#" -gt 0 ] || { echo "cosign_retry: --key requires an argument" >&2; return 2; }
        sign_key="$1"
        shift
        ;;
      --key=*)
        sign_key="${arg#--key=}"
        ;;
      --type)
        [ "$#" -gt 0 ] || { echo "cosign_retry: --type requires an argument" >&2; return 2; }
        attest_type="$1"
        shift
        ;;
      --type=*)
        attest_type="${arg#--type=}"
        ;;
      --rekor-url)
        [ "$#" -gt 0 ] || { echo "cosign_retry: --rekor-url requires an argument" >&2; return 2; }
        rekor_url="$1"
        shift
        ;;
      --rekor-url=*)
        rekor_url="${arg#--rekor-url=}"
        ;;
      --trusted-root)
        [ "$#" -gt 0 ] || { echo "cosign_retry: --trusted-root requires an argument" >&2; return 2; }
        trusted_root="$1"
        shift
        ;;
      --trusted-root=*)
        trusted_root="${arg#--trusted-root=}"
        ;;
      --allow-http-registry)
        allow_http=1
        ;;
      --allow-insecure-registry)
        allow_insecure=1
        ;;
      -a|--annotations|--predicate|--signing-config|--fulcio-url|--bundle|--payload|\
      --output-signature|--output-certificate|--output-payload|--attachment|\
      --attachment-tag-prefix|--registry-referrers-mode|--timeout|--timestamp-server-url|\
      --oidc-issuer|--oidc-client-id|--oidc-client-secret|--oidc-redirect-url|\
      --oidc-provider|--identity-token|--max-workers|--sk-slot|--pkcs11-key-path)
        [ "$#" -gt 0 ] && shift
        ;;
      --*=*|-y|--yes|--recursive|--replace|--force|--skip-confirmation|\
      --new-bundle-format|--use-signing-config|--record-creation-timestamp|\
      --no-upload|--tlog-upload)
        ;;
      -*)
        ;;
      *)
        targets+=("$arg")
        ;;
    esac
  done
}

parse_args "$@"

has_flag() {
  local needle="$1" item
  shift
  for item in "$@"; do
    case "$item" in
      "$needle"|"$needle"=*) return 0 ;;
    esac
  done
  return 1
}

is_rekor_409() {
  printf '%s' "$1" | grep -qiE \
    'createLogEntryConflict|an equivalent entry already exists in the transparency log|\[POST /api/v[12]/log/entries\]\[409\]'
}

is_transient_error() {
  if printf '%s' "$1" | grep -qiE \
    'unknown flag|flag needs an argument|no such file or directory|MANIFEST_UNKNOWN|NAME_UNKNOWN|(^|[^a-zA-Z0-9_])(UNAUTHORIZED|DENIED)([^a-zA-Z0-9_]|$)|PermissionDenied|invalid reference'; then
    return 1
  fi
  # Explicit transient signals: retryable status codes (408, 429, 5xx), timeouts,
  # and connection errors. These retry wherever they appear.
  if printf '%s' "$1" | grep -qiE \
    'timed out|timeout|deadline exceeded|connection reset|connection refused|broken pipe|unexpected EOF|(^|[^a-zA-Z0-9_])EOF([^a-zA-Z0-9_]|$)|temporary failure in name resolution|server misbehaving|network is unreachable|client connection lost|server closed idle connection|temporarily unavailable|TOOMANYREQUESTS|Too Many Requests|\[(408|429|500|502|503|504)\]|status( code)?[:= ]+(408|429|500|502|503|504)([^0-9]|$)|HTTP/[0-9.]+ (408|429|500|502|503|504)([^0-9]|$)|(^|[^0-9])(408 Request Timeout|429 Too Many Requests|500 Internal Server Error|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)([^a-zA-Z]|$)|rpc error: code = (Unavailable|DeadlineExceeded|Internal|ResourceExhausted|Aborted)|oauth2: cannot fetch token'; then
    return 0
  fi
  # A permanent 4xx status (any 4xx except 408 and 429) is not transient, even when
  # the message names Rekor or its log-entries endpoint.
  if printf '%s' "$1" | grep -qiE \
    '\[4[0-9][0-9]\]|status( code)?[:= ]+4[0-9][0-9]([^0-9]|$)|HTTP/[0-9.]+ 4[0-9][0-9]([^0-9]|$)|(^|[^0-9])(400 Bad Request|401 Unauthorized|403 Forbidden|404 Not Found|405 Method Not Allowed|409 Conflict|410 Gone|413 (Payload|Request Entity) Too Large|415 Unsupported Media Type|422 Unprocessable (Entity|Content))([^a-zA-Z]|$)'; then
    return 1
  fi
  # A Rekor mention with no status is treated as a transient upload failure.
  printf '%s' "$1" | grep -qiE \
    'rekor\.sigstore\.dev|/api/v[12]/log/entries|giving up after [0-9]+ attempt|transparency log|(^|[^a-zA-Z0-9_])tlog([^a-zA-Z0-9_]|$)|uploading to rekor'
}

next_delay() {
  local d="$1"
  d=$((d * 2))
  if [ "$max_delay" -gt 0 ] && [ "$d" -gt "$max_delay" ]; then
    d="$max_delay"
  fi
  printf '%s' "$d"
}

# Verify all target digests after a Rekor 409 conflict.
# Returns:
#   0  every target cryptographically verified on its exact digest
#   1  verification command failed (eligible for fresh retry if attempts remain)
#   2  unsafe/incomplete verification parameters (must fail closed immediately)
verify_after_409() {
  local verify_cmd verify_key target v_attempt v_delay v_out v_rc verified
  local verify_args=()

  if [ "${#targets[@]}" -eq 0 ]; then
    echo "cosign_retry: refusing to accept 409 without a target digest" >&2
    return 2
  fi
  for target in "${targets[@]}"; do
    if [[ ! "$target" =~ @sha256:[0-9a-f]{64}$ ]]; then
      echo "cosign_retry: refusing to accept 409 for non-digest ref '$target'" >&2
      return 2
    fi
  done

  if [ -n "${COSIGN_VERIFY_FLAGS:-}" ]; then
    read -r -a verify_args <<< "${COSIGN_VERIFY_FLAGS}"
  fi
  if [ "$allow_http" -eq 1 ] && ! has_flag "--allow-http-registry" ${verify_args[@]+"${verify_args[@]}"}; then
    verify_args+=(--allow-http-registry)
  fi
  if [ "$allow_insecure" -eq 1 ] && ! has_flag "--allow-insecure-registry" ${verify_args[@]+"${verify_args[@]}"}; then
    verify_args+=(--allow-insecure-registry)
  fi
  if [ -n "$rekor_url" ] && ! has_flag "--rekor-url" ${verify_args[@]+"${verify_args[@]}"}; then
    verify_args+=(--rekor-url "$rekor_url")
  fi
  if [ -n "$trusted_root" ] && ! has_flag "--trusted-root" ${verify_args[@]+"${verify_args[@]}"}; then
    verify_args+=(--trusted-root "$trusted_root")
  fi

  verify_key="${VERIFY_KEY:-$sign_key}"
  if [ -n "$verify_key" ]; then
    if ! has_flag "--key" ${verify_args[@]+"${verify_args[@]}"}; then
      verify_args+=(--key "$verify_key")
    fi
  else
    local has_id=0 has_issuer=0
    if has_flag "--certificate-identity" ${verify_args[@]+"${verify_args[@]}"} ||
      has_flag "--certificate-identity-regexp" ${verify_args[@]+"${verify_args[@]}"}; then
      has_id=1
    fi
    if has_flag "--certificate-oidc-issuer" ${verify_args[@]+"${verify_args[@]}"} ||
      has_flag "--certificate-oidc-issuer-regexp" ${verify_args[@]+"${verify_args[@]}"}; then
      has_issuer=1
    fi
    if [ "$has_id" -ne 1 ] || [ "$has_issuer" -ne 1 ]; then
      echo "cosign_retry: refusing to accept 409 without --key/VERIFY_KEY or certificate identity+issuer flags" >&2
      return 2
    fi
  fi

  if [ "$mode" = "attest" ]; then
    if [ -z "$attest_type" ]; then
      echo "cosign_retry: refusing to accept 409 for attest without --type" >&2
      return 2
    fi
    verify_cmd="verify-attestation"
    if ! has_flag "--type" ${verify_args[@]+"${verify_args[@]}"}; then
      verify_args+=(--type "$attest_type")
    fi
  else
    verify_cmd="verify"
  fi

  for target in "${targets[@]}"; do
    verified=0
    v_delay="$verify_delay"
    v_out=""
    v_rc=1
    for ((v_attempt = 1; v_attempt <= verify_attempts; v_attempt++)); do
      v_rc=0
      v_out=$("$cosign_bin" "$verify_cmd" ${verify_args[@]+"${verify_args[@]}"} "$target" 2>&1) || v_rc=$?
      if [ "$v_rc" -eq 0 ]; then
        verified=1
        break
      fi
      if [ "$v_attempt" -lt "$verify_attempts" ]; then
        echo "cosign_retry: 409 verification ($verify_cmd) attempt $v_attempt/$verify_attempts failed for $target; retrying in ${v_delay}s" >&2
        if [ "$v_delay" -gt 0 ]; then
          sleep "$v_delay"
        fi
        v_delay=$(next_delay "$v_delay")
      fi
    done
    if [ "$verified" -ne 1 ]; then
      [ -n "$v_out" ] && printf '%s\n' "$v_out" >&2
      echo "cosign_retry: Rekor 409 conflict verification ($verify_cmd) FAILED for $target" >&2
      return 1
    fi
  done

  return 0
}

delay="$retry_delay"
last_rc=1
for ((attempt = 1; attempt <= max_attempts; attempt++)); do
  rc=0
  out=$("$cosign_bin" "$mode" "$@" 2>&1) || rc=$?

  if [ "$rc" -eq 0 ]; then
    [ -n "$out" ] && printf '%s\n' "$out" >&2
    exit 0
  fi

  last_rc="$rc"
  [ -n "$out" ] && printf '%s\n' "$out" >&2

  if is_rekor_409 "$out"; then
    echo "cosign_retry: cosign $mode attempt $attempt/$max_attempts hit Rekor 409 conflict; verifying exact digest(s)" >&2
    vrc=0
    verify_after_409 || vrc=$?
    if [ "$vrc" -eq 0 ]; then
      echo "cosign_retry: verified existing $mode on ${targets[*]} after Rekor 409 conflict" >&2
      exit 0
    fi
    if [ "$vrc" -eq 2 ]; then
      exit "$last_rc"
    fi
    if [ "$attempt" -lt "$max_attempts" ]; then
      echo "cosign_retry: cosign $mode attempt $attempt/$max_attempts not yet verified after 409; retrying in ${delay}s" >&2
      if [ "$delay" -gt 0 ]; then
        sleep "$delay"
      fi
      delay=$(next_delay "$delay")
      continue
    fi
    echo "cosign_retry: cosign $mode failed closed after $max_attempts attempts (409 conflict unverified)" >&2
    exit "$last_rc"
  fi

  if is_transient_error "$out"; then
    if [ "$attempt" -lt "$max_attempts" ]; then
      echo "cosign_retry: cosign $mode attempt $attempt/$max_attempts failed (transient); retrying in ${delay}s" >&2
      if [ "$delay" -gt 0 ]; then
        sleep "$delay"
      fi
      delay=$(next_delay "$delay")
      continue
    fi
    echo "cosign_retry: cosign $mode failed after $max_attempts attempts" >&2
    exit "$last_rc"
  fi

  # Permanent error: fail closed immediately without retrying.
  exit "$last_rc"
done

exit "$last_rc"
