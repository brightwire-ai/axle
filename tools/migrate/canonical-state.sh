#!/usr/bin/env bash
# canonical-state.sh <slug> export|dry-run|apply|rollback|materialize|split-plan [flags]
#
# Explicit opt-in logical export / three-way|initial merge / CAS apply for Axle
# canonical SQLite + durable dreaming/MEMORY files. Default export-state.sh is
# unchanged. Source GKE: read-only node:sqlite transactions only.
#
#   export      --label baseline|source [--local-root <dir>] [--out <dir>]
#               Live export streams NDJSON via export-stream (no bulk source /tmp bundle).
#   materialize --source <bundle> --out <dir> [--schema-only]
#   split-plan  --plan <plan.json> --out <dir> --max-bytes <n>
#   dry-run/apply/rollback — see README
#
# Bundle dirs 0700 / files 0600. Stream payloads never go to card/tool logs.
set -euo pipefail
. "$(dirname "$0")/lib/common.sh"
require_slug "${1:-}"; shift || true
CMD="${1:-}"; shift || true
case "$CMD" in export|dry-run|apply|rollback|materialize|split-plan|preflight) ;; *)
  die "usage: canonical-state.sh <slug> export|dry-run|apply|rollback|materialize|split-plan|preflight ..."
esac

LABEL="source"; OUT=""; BASELINE=""; SOURCE_BUNDLE=""; LOCAL_ROOT=""; LOCAL_TARGET=""
YES=0; MODE=""; JOURNAL=""; RESOLUTION=""; PLAN=""; MAX_BYTES=""; SCHEMA_ONLY=0
while [ $# -gt 0 ]; do case "$1" in
  --label) LABEL="$2"; shift 2 ;;
  --out) OUT="$2"; shift 2 ;;
  --baseline) BASELINE="$2"; shift 2 ;;
  --source) SOURCE_BUNDLE="$2"; shift 2 ;;
  --local-root) LOCAL_ROOT="$2"; shift 2 ;;
  --local-target) LOCAL_TARGET="$2"; shift 2 ;;
  --mode) MODE="$2"; shift 2 ;;
  --journal) JOURNAL="$2"; shift 2 ;;
  --resolution) RESOLUTION="$2"; shift 2 ;;
  --plan) PLAN="$2"; shift 2 ;;
  --max-bytes) MAX_BYTES="$2"; shift 2 ;;
  --schema-only) SCHEMA_ONLY=1; shift ;;
  --yes) YES=1; shift ;;
  *) die "unknown flag $1" ;;
esac; done
case "$LABEL" in baseline|source) ;; *) die "--label must be baseline or source" ;; esac

HELPER="$LIB_DIR/canonical-state.mjs"
FAMILIES_JSON="$LIB_DIR/canonical-families.json"
need node
[ -f "$HELPER" ] || die "missing $HELPER"
[ -f "$FAMILIES_JSON" ] || die "missing $FAMILIES_JSON"
CANON_ROOT="$WORK/canonical"; mkdir -p "$CANON_ROOT"; chmod 700 "$CANON_ROOT" 2>/dev/null || true

run_local() {
  CANONICAL_FAMILIES_JSON="$FAMILIES_JSON" node --experimental-sqlite "$HELPER" "$@"
}

bundle_root() {
  local b=$1
  if [ -f "$b/manifest.json" ]; then echo "$b"
  elif [ -f "$b/tree/manifest.json" ]; then echo "$b/tree"
  else die "bundle manifest not found under $b"
  fi
}

export_local() {
  local root=$1 dest=$2
  step "canonical export-stream ($LABEL) from local root $root -> $dest"
  mkdir -p "$dest"; chmod 700 "$dest"
  # Host path: stream to private file then receive (never keep giant in-memory bundles)
  local stream
  stream=$(mktemp "${TMPDIR:-/tmp}/canonical-state-stream.XXXXXX")
  chmod 600 "$stream"
  CANONICAL_FAMILIES_JSON="$FAMILIES_JSON" node --experimental-sqlite "$HELPER" \
    export-stream --root "$root" --label "$LABEL" >"$stream"
  CANONICAL_FAMILIES_JSON="$FAMILIES_JSON" node --experimental-sqlite "$HELPER" \
    receive-stream --out "$dest" <"$stream"
  shred -u "$stream" 2>/dev/null || rm -f "$stream"
}

# Stage ONLY helper+families into unique source /tmp; stream NDJSON stdout through kubectl
# to the Mac receiver. No bulk source /tmp bundle; no state DB writes; counts on stderr only.
export_live() {
  local dest=$1
  local pod; pod=$(src_gateway_pod) || die "no running source gateway in $SOURCE_NS"
  step "canonical export-stream ($LABEL) from $SOURCE_NS/$pod (gateway read-only) -> $dest"
  mkdir -p "$dest/tree"; chmod 700 "$dest" "$dest/tree"

  local stage remote_stage local_stream
  stage=$(mktemp -d "${TMPDIR:-/tmp}/canonical-state-stage.XXXXXX")
  chmod 700 "$stage"
  cp "$HELPER" "$stage/canonical-state.mjs"
  cp "$FAMILIES_JSON" "$stage/canonical-families.json"
  chmod 600 "$stage/canonical-state.mjs" "$stage/canonical-families.json"

  remote_stage=$(src_kubectl -n "$SOURCE_NS" exec "$pod" -c gateway -- \
    sh -c 'umask 077; mktemp -d /tmp/canonical-state-export.XXXXXX')
  [ -n "$remote_stage" ] || die "failed to create remote staging dir"

  tar -C "$stage" -cf - canonical-state.mjs canonical-families.json \
    | src_kubectl -n "$SOURCE_NS" exec -i "$pod" -c gateway -- tar -C "$remote_stage" -xf -
  rm -rf "$stage"

  local_stream=$(mktemp "${TMPDIR:-/tmp}/canonical-state-stream.XXXXXX")
  chmod 600 "$local_stream"
  # stdout = NDJSON data channel only (redirected to private file; never card/tool logs)
  src_kubectl -n "$SOURCE_NS" exec "$pod" -c gateway -- \
    sh -c "CANONICAL_FAMILIES_JSON='$remote_stage/canonical-families.json' \
      node --max-old-space-size=256 --experimental-sqlite '$remote_stage/canonical-state.mjs' \
        export-stream --root /home/node/.openclaw --label '$LABEL'" \
    >"$local_stream"

  CANONICAL_FAMILIES_JSON="$FAMILIES_JSON" node --experimental-sqlite "$HELPER" \
    receive-stream --out "$dest/tree" <"$local_stream"
  shred -u "$local_stream" 2>/dev/null || rm -f "$local_stream"

  src_kubectl -n "$SOURCE_NS" exec "$pod" -c gateway -- rm -rf "$remote_stage" 2>/dev/null || true
  [ -f "$dest/tree/manifest.json" ] || die "export produced no manifest"
  log "exported bundle root: $dest/tree (via export-stream/receive-stream)"
}

case "$CMD" in
  export)
    DEST="${OUT:-$CANON_ROOT/$TS-$LABEL}"
    if [ -n "$LOCAL_ROOT" ]; then export_local "$LOCAL_ROOT" "$DEST"
    else need kubectl; export_live "$DEST"; fi
    ln -sfn "$DEST" "$CANON_ROOT/latest-$LABEL"
    log "done: $DEST"
    echo "$DEST"
    ;;
  materialize)
    [ -n "$SOURCE_BUNDLE" ] || die "materialize requires --source"
    [ -n "$OUT" ] || die "materialize requires --out"
    S=$(bundle_root "$SOURCE_BUNDLE")
    step "materialize logical bundle $S -> $OUT schema_only=$SCHEMA_ONLY"
    if [ "$SCHEMA_ONLY" = 1 ]; then
      run_local materialize --bundle "$S" --out "$OUT" --schema-only
    else
      run_local materialize --bundle "$S" --out "$OUT"
    fi
    ;;
  split-plan)
    [ -n "$PLAN" ] || die "split-plan requires --plan"
    [ -n "$OUT" ] || die "split-plan requires --out"
    [ -n "$MAX_BYTES" ] || die "split-plan requires --max-bytes"
    step "split-plan $PLAN -> $OUT max-bytes=$MAX_BYTES"
    run_local split-plan --plan "$PLAN" --out "$OUT" --max-bytes "$MAX_BYTES"
    ;;
  dry-run|apply)
    [ -n "$SOURCE_BUNDLE" ] || die "$CMD requires --source"
    [ -n "$LOCAL_TARGET" ] || die "$CMD requires --local-target (stage Azure PVC clone or in-pod root)"
    S=$(bundle_root "$SOURCE_BUNDLE")
    PLAN_DIR="$CANON_ROOT/$TS-plan"; mkdir -p "$PLAN_DIR"; chmod 700 "$PLAN_DIR"
    args=(merge --source "$S" --target-root "$LOCAL_TARGET" --out "$PLAN_DIR/plan.json")
    if [ -n "$BASELINE" ]; then
      B=$(bundle_root "$BASELINE")
      args+=(--baseline "$B" --mode "${MODE:-three-way}")
    else
      args+=(--mode "${MODE:-initial}")
    fi
    [ -n "$RESOLUTION" ] && args+=(--resolution "$RESOLUTION")
    if [ "$CMD" = apply ]; then
      [ "$YES" = 1 ] || die "apply requires --yes"
      [ -n "$JOURNAL" ] && args+=(--journal "$JOURNAL")
      args+=(--apply)
    fi
    step "canonical $CMD mode=${MODE:-auto} target=$LOCAL_TARGET"
    run_local "${args[@]}"
    log "plan: $PLAN_DIR/plan.json"
    echo "$PLAN_DIR"
    ;;
  rollback)
    [ -n "$JOURNAL" ] || die "rollback requires --journal"
    [ -n "$LOCAL_TARGET" ] || die "rollback requires --local-target"
    [ "$YES" = 1 ] || die "rollback requires --yes"
    run_local rollback --journal "$JOURNAL" --target-root "$LOCAL_TARGET"
    ;;
  preflight)
    [ -n "$LOCAL_ROOT" ] || die "preflight requires --local-root"
    step "canonical preflight (metadata only) root=$LOCAL_ROOT"
    run_local preflight --root "$LOCAL_ROOT"
    ;;
esac
