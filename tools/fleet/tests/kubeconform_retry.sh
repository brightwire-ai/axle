#!/usr/bin/env bash
# kubeconform with a schema cache and a bounded retry for transient schema-fetch failures. Source this file, then:
#
#   kubeconform_retry <work dir> <kubeconform arguments...>
#
# kubeconform downloads schemas over HTTP, so a network or HTTP error fails a run that has nothing wrong with its
# manifests. This wrapper keeps the downloaded schemas in <work dir>/cache across attempts and captures stdout and
# stderr in <work dir>/output.log. It returns 0 when kubeconform passes. It runs at most 3 attempts, and retries only
# when the captured output is empty or names a download problem and reports no invalid resource. An invalid
# resource, or any failure that is not a download problem, fails on the first attempt. A failure prints the captured
# output to stderr and returns kubeconform's exit status, so a retry never turns a failure into a pass. The caller
# removes <work dir>. KUBECONFORM_RETRY_BACKOFF is the first wait in seconds (default 2); the wait doubles.

# Output that reports a resource that failed schema validation. This is never retried.
_kubeconform_invalid() {
  grep -Eq ' is invalid: |Invalid: [1-9]' "$1"
}

# Output that names a download, HTTP or network problem (the first two are kubeconform's own messages).
_kubeconform_transient() {
  grep -Eiq 'failed downloading schema|error while downloading schema|could not download schema|connection (refused|reset|timed out)|timeout|timed out|deadline exceeded|tls handshake|tls: |unexpected eof|: eof|no such host|temporary failure|network is unreachable|too many requests|bad gateway|service unavailable|internal server error|HTTP status (429|5[0-9][0-9])' "$1"
}

kubeconform_retry() {
  local work=$1 attempts=3 wait=${KUBECONFORM_RETRY_BACKOFF:-2} attempt=1 rc log
  shift
  log="$work/output.log"
  mkdir -p "$work/cache" || return 1
  while :; do
    rc=0
    kubeconform -cache "$work/cache" "$@" > "$log" 2>&1 || rc=$?
    [ "$rc" -eq 0 ] && return 0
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
  return "$rc"
}
