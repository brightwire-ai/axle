#!/usr/bin/env bash
# After re-index: validate migrated eval sources, optionally remap and score parity.
# --map uses the SAME source/target prefixes as the verified bucket copy.
set -euo pipefail
. "$(dirname "$0")/lib/common.sh"
require_slug "${1:-}"; shift || true
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --provider) set_provider "$2"; shift 2 ;;
    --map|--baseline-mrr|--mode) args+=("$1" "$2"); shift 2 ;;
    --apply|--rerank) args+=("$1"); shift ;;
    *) die "unknown flag $1" ;;
  esac
done
[ "$PROVIDER" = azure ] || die "--provider azure is required (target only)"
need python3
pod=$(axle_kubectl -n "$AXLE_NS" get pod -l axle.dev/module=rag-api,axle.dev/module-hook!=true --field-selector=status.phase=Running -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' | head -1)
[ -n "$pod" ] || die "no running target rag-api pod in $AXLE_NS"
axle kubectl -n "$AXLE_NS" exec -i "$pod" -c rag-api -- python - "${args[@]}" < "$LIB_DIR/rag-eval-remap.py"
