#!/usr/bin/env bash
# module-row-delta.sh export|plan|apply|emit-apply
#
# Opt-in logical incremental merge for Planka (PostgreSQL) and Books/Akaunting
# (MySQL). Default apply is dry-run. Pass --yes to write. Does not bulk-restore,
# delete target-only rows, or copy notification/action/session/credential columns.
#
#   export --module planka|books --role source|target|base --out <dir>
#          [--local] [--kubeconfig <path>] [--namespace <ns>]
#   plan   --module planka|books --source <dir> --target <dir> --out <plan.json>
#          [--base <dir>] [--resolutions <file>] [--identity-map <file>]
#   apply  --module planka|books --source <dir> --target <dir> --plan <plan.json>
#          [--base <dir>] [--resolutions <file>] [--identity-map <file>]
#          [--yes] [--receipt <path>] [--local]
#   emit-apply --module planka|books --source <dir> --target <dir> --plan <plan.json>
#          --out <file.sql> [--yes]
#
# --local uses a host psql or mysql client. The default remote path does not.
# Planka pods have node and the pg driver, not psql. Akaunting pods have php,
# not mysql or node. A port-forward into the app pod does not reach the private
# database, and this job does not write the source pod. Remote export streams a
# read-only snapshot through stdin of `node -e` or `php -r`. Remote apply streams
# the same native SQL to the target interpreter. --role source never applies.
set -euo pipefail
umask 077

TOOLS_DIR="$(cd "$(dirname "$0")" && pwd)"
HELPER="$TOOLS_DIR/lib/module-row-delta.mjs"

die() { printf '%s\n' "ERROR: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null || die "missing $1"; }

CMD="${1:-}"; shift || true
case "$CMD" in export|plan|apply|emit-apply|help|--help) ;; *)
  die "usage: module-row-delta.sh export|plan|apply|emit-apply ..."
esac

MODULE=""; ROLE="source"; ROLE_SET=0; OUT=""; SOURCE=""; TARGET=""; BASE=""; PLAN=""
RESOLUTIONS=""; IDENTITY=""; ARCHIVE=""; RECEIPT=""; YES=0; LOCAL=0
KUBECONFIG_PATH="${KUBECONFIG:-}"; NAMESPACE=""
DEPLOY=""; CONTAINER=""

while [ $# -gt 0 ]; do case "$1" in
  --module) MODULE="$2"; shift 2 ;;
  --role) ROLE="$2"; ROLE_SET=1; shift 2 ;;
  --out) OUT="$2"; shift 2 ;;
  --source) SOURCE="$2"; shift 2 ;;
  --target) TARGET="$2"; shift 2 ;;
  --base) BASE="$2"; shift 2 ;;
  --plan) PLAN="$2"; shift 2 ;;
  --resolutions) RESOLUTIONS="$2"; shift 2 ;;
  --identity-map) IDENTITY="$2"; shift 2 ;;
  --archive) ARCHIVE="$2"; shift 2 ;;
  --receipt) RECEIPT="$2"; shift 2 ;;
  --yes) YES=1; shift ;;
  --local) LOCAL=1; shift ;;
  --kubeconfig) KUBECONFIG_PATH="$2"; shift 2 ;;
  --namespace) NAMESPACE="$2"; shift 2 ;;
  --deploy) DEPLOY="$2"; shift 2 ;;
  --container) CONTAINER="$2"; shift 2 ;;
  *) die "unknown flag $1" ;;
esac; done

need node
[ -f "$HELPER" ] || die "missing $HELPER"
case "$MODULE" in
  "") [ "$CMD" = help ] || [ "$CMD" = --help ] || die "--module planka|books required" ;;
  planka|books) ;;
  *) die "unknown module" ;;
esac
if [ "$MODULE" = planka ]; then
  DEPLOY="${DEPLOY:-deploy/planka}"; CONTAINER="${CONTAINER:-planka}"
elif [ "$MODULE" = books ]; then
  DEPLOY="${DEPLOY:-deploy/akaunting}"; CONTAINER="${CONTAINER:-akaunting}"
fi
if [ -n "$NAMESPACE" ]; then
  [[ "$NAMESPACE" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]] || die "invalid --namespace"
fi

run_local() { node "$HELPER" "$@"; }

refuse_source_write() {
  if [ "$ROLE_SET" = 1 ] && [ "$ROLE" = source ]; then die "source_write_refused"; fi
}

remote_flags() {
  need kubectl
  [ -n "$NAMESPACE" ] || die "--namespace required for remote operations (or pass --local)"
  [ -n "$KUBECONFIG_PATH" ] || die "--kubeconfig required for remote operations (or pass --local)"
  REMOTE=(--kubectl kubectl --namespace "$NAMESPACE" --kubeconfig "$KUBECONFIG_PATH" --deploy "$DEPLOY" --container "$CONTAINER")
}

case "$CMD" in
  help|--help)
    node "$HELPER" --help
    ;;
  plan)
    [ -n "$SOURCE" ] && [ -n "$TARGET" ] && [ -n "$OUT" ] || die "--source --target --out required"
    args=(plan --module "$MODULE" --source "$SOURCE" --target "$TARGET" --out "$OUT")
    [ -n "$BASE" ] && args+=(--base "$BASE")
    [ -n "$RESOLUTIONS" ] && args+=(--resolutions "$RESOLUTIONS")
    [ -n "$IDENTITY" ] && args+=(--identity-map "$IDENTITY")
    [ -n "$ARCHIVE" ] && args+=(--archive "$ARCHIVE")
    run_local "${args[@]}"
    ;;
  emit-apply)
    refuse_source_write
    [ -n "$SOURCE" ] && [ -n "$TARGET" ] && [ -n "$PLAN" ] && [ -n "$OUT" ] || die "--source --target --plan --out required"
    args=(emit-apply --module "$MODULE" --role target --source "$SOURCE" --target "$TARGET" --plan "$PLAN" --out "$OUT")
    [ -n "$BASE" ] && args+=(--base "$BASE")
    [ -n "$RESOLUTIONS" ] && args+=(--resolutions "$RESOLUTIONS")
    [ -n "$IDENTITY" ] && args+=(--identity-map "$IDENTITY")
    [ "$YES" = 1 ] && args+=(--yes)
    run_local "${args[@]}"
    ;;
  export|apply)
    if [ "$CMD" = apply ]; then refuse_source_write; fi
    if [ "$LOCAL" = 1 ]; then
      if [ "$CMD" = export ]; then
        [ -n "$OUT" ] || die "--out required"
        run_local export --module "$MODULE" --role "$ROLE" --out "$OUT"
      else
        [ -n "$SOURCE" ] && [ -n "$TARGET" ] && [ -n "$PLAN" ] || die "--source --target --plan required"
        args=(apply --module "$MODULE" --role target --source "$SOURCE" --target "$TARGET" --plan "$PLAN")
        [ -n "$BASE" ] && args+=(--base "$BASE")
        [ -n "$RESOLUTIONS" ] && args+=(--resolutions "$RESOLUTIONS")
        [ -n "$IDENTITY" ] && args+=(--identity-map "$IDENTITY")
        [ -n "$RECEIPT" ] && args+=(--receipt "$RECEIPT")
        [ "$YES" = 1 ] && args+=(--yes)
        run_local "${args[@]}"
      fi
    else
      remote_flags
      if [ "$CMD" = export ]; then
        [ -n "$OUT" ] || die "--out required"
        run_local remote-export --module "$MODULE" --role "$ROLE" --out "$OUT" "${REMOTE[@]}"
      else
        [ -n "$SOURCE" ] && [ -n "$TARGET" ] && [ -n "$PLAN" ] || die "--source --target --plan required"
        args=(remote-apply --module "$MODULE" --role target --source "$SOURCE" --target "$TARGET" --plan "$PLAN" "${REMOTE[@]}")
        [ -n "$BASE" ] && args+=(--base "$BASE")
        [ -n "$RESOLUTIONS" ] && args+=(--resolutions "$RESOLUTIONS")
        [ -n "$IDENTITY" ] && args+=(--identity-map "$IDENTITY")
        [ -n "$RECEIPT" ] && args+=(--receipt "$RECEIPT")
        [ "$YES" = 1 ] && args+=(--yes)
        run_local "${args[@]}"
      fi
    fi
    ;;
esac
