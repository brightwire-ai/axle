#!/usr/bin/env bash
# twenty-workspace-rows.sh export|plan|apply [flags]
#
# Explicit opt-in source-only logical row merge for Twenty workspace business
# objects (task / opportunity + allowlisted junctions/FK closure). Default apply
# is dry-run; pass --yes for live apply (operator opt-in; no extra approval flow).
# Does not change export-modules/import-modules/canonical-state.
#
#   export --out <dir> [--scope cohort|full] [--kubeconfig <path>] [--namespace <namespace>]
#          [--slug <subdomain>] [--local]
#   full remote export streams the helper over stdin (no source pod files).
#   plan   --source <export-dir> --out <plan.json> [--resolution <file>] [--kubeconfig <path>] [--local]
#   apply  --source <export-dir> --plan <plan.json> [--resolution <file>] [--kubeconfig <path>] [--local]
#          [--yes] [--receipt <path>]
#   --resolution is full-scope only. Each entry is preserve-target with both stable hashes.
#
# Bundle/plan/receipt files are 0600; dirs 0700. Stdout is summary JSON only.
# Remote cleanup only removes generated /tmp/twr-* mktemp paths.
set -euo pipefail
umask 077

TOOLS_DIR="$(cd "$(dirname "$0")" && pwd)"
LIB_DIR="$TOOLS_DIR/lib"
HELPER="$LIB_DIR/twenty-workspace-rows.mjs"

die() { printf '%s\n' "ERROR: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null || die "missing $1"; }
step() { printf '[twenty-workspace-rows] %s\n' "$*" >&2; }

CMD="${1:-}"; shift || true
case "$CMD" in export|plan|apply|help|--help|print-full-source-argv) ;; *)
  die "usage: twenty-workspace-rows.sh export|plan|apply ..."
esac

OUT=""; SOURCE=""; PLAN=""; YES=0; LOCAL=0; SCOPE="cohort"; RESOLUTION=""
KUBECONFIG_PATH="${KUBECONFIG:-}"; NAMESPACE=""
SLUG=""; RECEIPT=""; DEPLOY="deploy/twenty"; CONTAINER="twenty"
PG_URL_ENV="PG_DATABASE_URL"

while [ $# -gt 0 ]; do case "$1" in
  --out) OUT="$2"; shift 2 ;;
  --source) SOURCE="$2"; shift 2 ;;
  --plan) PLAN="$2"; shift 2 ;;
  --yes) YES=1; shift ;;
  --local) LOCAL=1; shift ;;
  --kubeconfig) KUBECONFIG_PATH="$2"; shift 2 ;;
  --namespace) NAMESPACE="$2"; shift 2 ;;
  --slug) SLUG="$2"; shift 2 ;;
  --receipt) RECEIPT="$2"; shift 2 ;;
  --deploy) DEPLOY="$2"; shift 2 ;;
  --container) CONTAINER="$2"; shift 2 ;;
  --pg-url-env) PG_URL_ENV="$2"; shift 2 ;;
  --scope) SCOPE="$2"; shift 2 ;;
  --resolution) RESOLUTION="$2"; shift 2 ;;
  *) die "unknown flag $1" ;;
esac; done

need node
need kubectl
[ -f "$HELPER" ] || die "missing $HELPER"

# Strict validation before any kubectl / remote action (no sh-string interpolation of these).
validate_slug() {
  local s="$1"
  [ -z "$s" ] && return 0
  [[ "$s" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || die "invalid --slug (expected lowercase dns-label)"
}
validate_env_name() {
  local e="$1"
  [[ "$e" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || die "invalid --pg-url-env name"
}
validate_namespace() {
  local n="$1"
  [[ "$n" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]] || die "invalid --namespace"
}
validate_slug "$SLUG"
validate_env_name "$PG_URL_ENV"
case "$SCOPE" in cohort|full) ;; *) die "invalid --scope (cohort|full)" ;; esac

# Remote full export argv: node reads the helper on stdin. No pod path, mktemp, or cp.
full_source_exec_args() {
  FULL_EXEC_ARGS=(exec -i "$DEPLOY" -c "$CONTAINER" -- node --input-type=module - export --scope full --stdout --pg-url-env "$PG_URL_ENV")
  if [ -n "$SLUG" ]; then
    FULL_EXEC_ARGS+=(--slug "$SLUG")
  fi
}

if [ "$CMD" = "print-full-source-argv" ]; then
  full_source_exec_args
  printf '%s\n' "${FULL_EXEC_ARGS[@]}"
  exit 0
fi
if [ -n "$NAMESPACE" ]; then
  validate_namespace "$NAMESPACE"
elif [ "$LOCAL" != 1 ] && [ "$CMD" != help ] && [ "$CMD" != --help ]; then
  die "--namespace required for remote operations"
fi

# Only generated mktemp /tmp/twr-* paths may be removed remotely.
REMOTE_CLEANUP=()
track_remote() {
  local p="$1"
  case "$p" in
    /tmp/twr-*) REMOTE_CLEANUP+=("$p") ;;
    *) die "refusing to track non-twr remote path for cleanup" ;;
  esac
}
cleanup_remotes() {
  local p
  for p in "${REMOTE_CLEANUP[@]+"${REMOTE_CLEANUP[@]}"}"; do
    case "$p" in
      /tmp/twr-*)
        kc -n "$NAMESPACE" exec "$DEPLOY" -c "$CONTAINER" -- rm -rf -- "$p" 2>/dev/null || true
        ;;
      *)
        die "refusing remote rm of non-twr path"
        ;;
    esac
  done
  REMOTE_CLEANUP=()
}

kc() {
  if [ -n "$KUBECONFIG_PATH" ]; then kubectl --kubeconfig "$KUBECONFIG_PATH" "$@"; else kubectl "$@"; fi
}

pod_name() {
  local pod
  pod=$(kc -n "$NAMESPACE" get pods -o jsonpath='{range .items[?(@.status.phase=="Running")]}{.metadata.name}{"\n"}{end}' \
    | awk '/^twenty-[a-z0-9]/ && $0 !~ /redis/ {print; exit}')
  [ -n "$pod" ] || die "could not resolve Running twenty pod in $NAMESPACE"
  printf '%s\n' "$pod"
}

stage_helper_in_pod() {
  local remote pod
  # shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
  remote=$(kc -n "$NAMESPACE" exec "$DEPLOY" -c "$CONTAINER" -- sh -c 'p=$(mktemp /tmp/twr-helper-XXXXXX); mv "$p" "$p.mjs"; printf %s "$p.mjs"')
  track_remote "$remote"
  pod=$(pod_name)
  kc -n "$NAMESPACE" cp "$HELPER" "$pod:$remote" -c "$CONTAINER"
  kc -n "$NAMESPACE" exec "$DEPLOY" -c "$CONTAINER" -- test -s "$remote"
  printf '%s\n' "$remote"
}

bundle_files() {
  local host_dir="$1"
  local scope
  scope=$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(j.scope==="full"?"full":"cohort")' "$host_dir/manifest.json")
  if [ "$scope" = "full" ]; then
    printf '%s\n' manifest.json company.jsonl person.jsonl opportunity.jsonl task.jsonl taskTarget.jsonl note.jsonl noteTarget.jsonl
  else
    printf '%s\n' manifest.json company.jsonl person.jsonl opportunity.jsonl task.jsonl taskTarget.jsonl
  fi
}

stage_dir_to_pod() {
  local host_dir="$1"
  local remote pod f
  # shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
  remote=$(kc -n "$NAMESPACE" exec "$DEPLOY" -c "$CONTAINER" -- sh -c 'd=$(mktemp -d /tmp/twr-src-XXXXXX); chmod 700 "$d"; printf %s "$d"')
  track_remote "$remote"
  pod=$(pod_name)
  while IFS= read -r f; do
    [ -f "$host_dir/$f" ] || die "missing $host_dir/$f"
    kc -n "$NAMESPACE" cp "$host_dir/$f" "$pod:$remote/$f" -c "$CONTAINER"
  done < <(bundle_files "$host_dir")
  printf '%s\n' "$remote"
}

stage_file_to_pod() {
  local host_file="$1"
  local remote pod
  # shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
  remote=$(kc -n "$NAMESPACE" exec "$DEPLOY" -c "$CONTAINER" -- sh -c 'p=$(mktemp /tmp/twr-file-XXXXXX); printf %s "$p"')
  track_remote "$remote"
  pod=$(pod_name)
  kc -n "$NAMESPACE" cp "$host_file" "$pod:$remote" -c "$CONTAINER"
  printf '%s\n' "$remote"
}

fetch_file_from_pod() {
  local remote="$1"
  local host_file="$2"
  local pod
  pod=$(pod_name)
  kc -n "$NAMESPACE" cp "$pod:$remote" "$host_file" -c "$CONTAINER"
  chmod 600 "$host_file" 2>/dev/null || true
}

# Build node argv for remote exec without sh -c interpolation of slug/env.
remote_node() {
  # usage: remote_node <helper> <cmd> [extra node args...]
  local helper="$1"; shift
  kc -n "$NAMESPACE" exec "$DEPLOY" -c "$CONTAINER" -- node "$helper" "$@"
}

run_local() { node "$HELPER" "$@"; }

host_archive_preserved() {
  local scope
  [ -f "$SOURCE/manifest.json" ] || return 0
  scope=$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(j.scope==="full"?"full":"cohort")' "$SOURCE/manifest.json")
  if [ "$scope" = "full" ]; then
    node "$HELPER" archive-preserved-sources --source "$SOURCE" --plan "$OUT"
  fi
}

case "$CMD" in
  help|--help)
    node "$HELPER" --help
    ;;
  export)
    [ -n "$OUT" ] || die "--out required"
    mkdir -p "$OUT"; chmod 700 "$OUT"
    if [ "$LOCAL" = 1 ]; then
      step "export (local)"
      args=(export --out "$OUT" --pg-url-env "$PG_URL_ENV")
      if [ "$SCOPE" = "full" ]; then args+=(--scope full); fi
      [ -n "$SLUG" ] && args+=(--slug "$SLUG")
      run_local "${args[@]}"
    elif [ "$SCOPE" = "full" ]; then
      [ -n "$KUBECONFIG_PATH" ] || die "--kubeconfig required for live export (or pass --local)"
      step "export full via stdin (no source pod files)"
      full_source_exec_args
      for a in "${FULL_EXEC_ARGS[@]}"; do
        case "$a" in
          *mktemp*|*"/tmp"*|cp|tee) die "full source export argv refused" ;;
        esac
      done
      # Helper source is stdin. Stdout is the NDJSON stream. No kubectl cp and no pod files.
      # shellcheck disable=SC2094  # HELPER is the node program and its stdin payload; neither side truncates it
      kc -n "$NAMESPACE" "${FULL_EXEC_ARGS[@]}" < "$HELPER" | node "$HELPER" receive --out "$OUT"
    else
      [ -n "$KUBECONFIG_PATH" ] || die "--kubeconfig required for live export (or pass --local)"
      step "export via $DEPLOY ($NAMESPACE)"
      remote=$(stage_helper_in_pod)
      # shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
      remote_dir=$(kc -n "$NAMESPACE" exec "$DEPLOY" -c "$CONTAINER" -- sh -c 'd=$(mktemp -d /tmp/twr-export-XXXXXX); chmod 700 "$d"; printf %s "$d"')
      track_remote "$remote_dir"
      export_args=(export --out "$remote_dir" --pg-url-env "$PG_URL_ENV")
      [ -n "$SLUG" ] && export_args+=(--slug "$SLUG")
      remote_node "$remote" "${export_args[@]}" >"$OUT/export-summary.json"
      chmod 600 "$OUT/export-summary.json"
      pod=$(pod_name)
      for f in manifest.json company.jsonl person.jsonl opportunity.jsonl task.jsonl taskTarget.jsonl; do
        kc -n "$NAMESPACE" cp "$pod:$remote_dir/$f" "$OUT/$f" -c "$CONTAINER"
        chmod 600 "$OUT/$f"
      done
      cleanup_remotes
      cat "$OUT/export-summary.json"
    fi
    ;;
  plan)
    [ -n "$SOURCE" ] || die "--source required"
    [ -n "$OUT" ] || die "--out required"
    if [ "$LOCAL" = 1 ]; then
      args=(plan --source "$SOURCE" --out "$OUT" --pg-url-env "$PG_URL_ENV")
      [ -n "$SLUG" ] && args+=(--slug "$SLUG")
      [ -n "$RESOLUTION" ] && args+=(--resolution "$RESOLUTION")
      run_local "${args[@]}"
      host_archive_preserved
    else
      [ -n "$KUBECONFIG_PATH" ] || die "--kubeconfig required for live plan (or pass --local)"
      step "plan via $DEPLOY ($NAMESPACE)"
      remote=$(stage_helper_in_pod)
      remote_src=$(stage_dir_to_pod "$SOURCE")
      # shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
      remote_plan=$(kc -n "$NAMESPACE" exec "$DEPLOY" -c "$CONTAINER" -- sh -c 'p=$(mktemp /tmp/twr-plan-XXXXXX); mv "$p" "$p.json"; printf %s "$p.json"')
      track_remote "$remote_plan"
      summary="${OUT%.json}.summary.json"
      plan_args=(plan --source "$remote_src" --out "$remote_plan" --pg-url-env "$PG_URL_ENV")
      [ -n "$SLUG" ] && plan_args+=(--slug "$SLUG")
      if [ -n "$RESOLUTION" ]; then
        remote_resolution=$(stage_file_to_pod "$RESOLUTION")
        plan_args+=(--resolution "$remote_resolution")
      fi
      remote_node "$remote" "${plan_args[@]}" >"$summary"
      fetch_file_from_pod "$remote_plan" "$OUT"
      chmod 600 "$OUT" "$summary" 2>/dev/null || true
      cleanup_remotes
      host_archive_preserved
      cat "$summary"
    fi
    ;;
  apply)
    [ -n "$SOURCE" ] || die "--source required"
    [ -n "$PLAN" ] || die "--plan required"
    if [ "$LOCAL" = 1 ]; then
      args=(apply --source "$SOURCE" --plan "$PLAN" --pg-url-env "$PG_URL_ENV")
      [ -n "$RECEIPT" ] && args+=(--receipt "$RECEIPT")
      [ -n "$SLUG" ] && args+=(--slug "$SLUG")
      [ -n "$RESOLUTION" ] && args+=(--resolution "$RESOLUTION")
      if [ "$YES" = 1 ]; then args+=(--yes); fi
      run_local "${args[@]}"
    else
      [ -n "$KUBECONFIG_PATH" ] || die "--kubeconfig required for remote apply"
      if [ "$YES" = 1 ]; then
        step "apply --yes via $DEPLOY ($NAMESPACE)"
      else
        step "apply dry-run via $DEPLOY ($NAMESPACE)"
      fi
      remote=$(stage_helper_in_pod)
      remote_src=$(stage_dir_to_pod "$SOURCE")
      remote_plan=$(stage_file_to_pod "$PLAN")
      # shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
      remote_receipt=$(kc -n "$NAMESPACE" exec "$DEPLOY" -c "$CONTAINER" -- sh -c 'p=$(mktemp /tmp/twr-receipt-XXXXXX); mv "$p" "$p.json"; printf %s "$p.json"')
      track_remote "$remote_receipt"
      if [ -n "$RECEIPT" ]; then
        host_receipt="$RECEIPT"
      elif [ "$YES" = 1 ]; then
        host_receipt="$SOURCE/apply.receipt.json"
      else
        host_receipt="$SOURCE/apply-dry-run.receipt.json"
      fi
      case "$host_receipt" in
        *.receipt.json) host_summary="${host_receipt%.receipt.json}.summary.json" ;;
        *) host_summary="${host_receipt}.summary.json" ;;
      esac
      summary_tmp=$(mktemp)
      apply_args=(apply --source "$remote_src" --plan "$remote_plan" --pg-url-env "$PG_URL_ENV" --receipt "$remote_receipt")
      [ -n "$SLUG" ] && apply_args+=(--slug "$SLUG")
      if [ -n "$RESOLUTION" ]; then
        remote_resolution=$(stage_file_to_pod "$RESOLUTION")
        apply_args+=(--resolution "$remote_resolution")
      fi
      if [ "$YES" = 1 ]; then apply_args+=(--yes); fi
      # Do not retry on failure — fetch receipt if present, then cleanup.
      set +e
      remote_node "$remote" "${apply_args[@]}" >"$summary_tmp"
      apply_rc=$?
      set -e
      # Always try to retain completed receipt before temp cleanup.
      fetch_file_from_pod "$remote_receipt" "$host_receipt" 2>/dev/null || true
      if [ -s "$summary_tmp" ]; then
        cp "$summary_tmp" "$host_summary"
      fi
      rm -f "$summary_tmp"
      chmod 600 "$host_receipt" "$host_summary" 2>/dev/null || true
      cleanup_remotes
      if [ "$apply_rc" -ne 0 ]; then
        die "remote apply failed rc=$apply_rc (receipt retained at $host_receipt if written)"
      fi
      cat "$host_summary"
    fi
    ;;
esac
