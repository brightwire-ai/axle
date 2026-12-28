#!/usr/bin/env bash
# rag-reindex.sh <slug> [--model <name>] [--dimensions <n>] [--memory-model <name>] [--fleet-dir <dir>]
#                       [--provider gcp|azure] [--pr] [--repo <owner/name>]          render the fleet change
# rag-reindex.sh <slug> --drop [--dimensions <n>] [--yes]                            drop chunks before the sync
# rag-reindex.sh <slug> --unset [--pr] [--repo <owner/name>]                         forceReindex off afterwards
# rag-reindex.sh <slug> --status                                                     schema and chunk counts
#
# The embedding switch of a target spoke's RAG corpus, as modules/rag-api/migrations/migrate.md documents it
# (plan unit A12; the A10 decision is recorded there and in docs/runbooks/azure-foundation.md): on Azure the
# embedding model is text-embedding-3-large shortened to 1536 dimensions (OpenAI `dimensions`), so
# `chunks.embedding` stays vector(1536) under the pgvector 2,000-dimension HNSW limit. The rag-api schema hook
# refuses a dimension change, so the sequence is:
#
#   1. render   modules.yaml rag-api entry: embedding.model / embedding.dimensions / embedding.sendDimensions true,
#               indexer.forceReindex true; values.yaml gateway.memory.search.model (the gateway's memorySearch
#               index, class 4, is rebuilt on the new model). One fleet PR (--pr, --repo opens it with gh).
#   2. --drop   right before that PR merges: DROP TABLE chunks as the module role, through the running rag-api pod
#               (the pre-upgrade backup hook keeps the old corpus). No-op when chunks is already vector(<n>).
#               If the old pod restarts before the sync it re-creates vector(<old>); run --drop again.
#   3. merge    Argo syncs: the migrate hook creates chunks vector(<n>) and rewrites rag_schema to the new model
#               and dimensions; the indexer's next scheduled run re-embeds every document (forceReindex).
#   4. --unset  after that run (--status shows the chunk count back): forceReindex false in a second PR.
#
# Values in the target fleet checkout only; the database is reached as the module role inside the tenant
# namespace (no admin credential on the seat). Nothing is printed from the database but counts and type names.
set -euo pipefail
. "$(dirname "$0")/lib/common.sh"
require_slug "${1:-}"; shift || true
MODEL="text-embedding-3-large"; DIMS=1536; MEM_MODEL=""; MODE=render; PR=0; REPO=""; YES=0
while [ $# -gt 0 ]; do case "$1" in
  --model) MODEL="$2"; shift 2 ;;
  --dimensions) DIMS="$2"; shift 2 ;;
  --memory-model) MEM_MODEL="$2"; shift 2 ;;
  --fleet-dir) FLEET_DIR="$2"; shift 2 ;;
  --provider) set_provider "$2"; shift 2 ;;
  --drop) MODE=drop; shift ;;
  --unset) MODE="unset"; shift ;;
  --status) MODE=status; shift ;;
  --pr) PR=1; shift ;;
  --repo) REPO="$2"; shift 2 ;;
  --yes) YES=1; shift ;;
  *) die "unknown flag $1" ;;
esac; done
[[ "$DIMS" =~ ^[1-9][0-9]{1,4}$ ]] || die "--dimensions must be a positive integer"
[ "$DIMS" -le 2000 ] || die "--dimensions $DIMS is over the pgvector HNSW limit (2000) on vector; halfvec support would be needed first (A10b)"
[[ "$MODEL" =~ ^[A-Za-z0-9._/:-]+$ ]] || die "--model has unexpected characters"
MEM_MODEL="${MEM_MODEL:-$MODEL}"
[[ "$MEM_MODEL" =~ ^[A-Za-z0-9._/:-]+$ ]] || die "--memory-model has unexpected characters"
need python3

# rag_db <python body>  runs in the target rag-api container as the module role (DSN from its own env)
rag_db() {
  local pod
  pod=$(axle_kubectl -n "$AXLE_NS" get pod -l axle.dev/module=rag-api,axle.dev/module-hook!=true --field-selector=status.phase=Running \
        -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' 2>/dev/null | head -1)
  [ -n "$pod" ] || die "no running rag-api pod in $AXLE_NS (a pod refusing to start on a dimension mismatch: run --drop from the migrate hook image, migrations/migrate.md)"
  axle kubectl -n "$AXLE_NS" exec -i "$pod" -c rag-api -- python - "$DIMS" <<<"import json, sys
import psycopg2
from app import config
dims = int(sys.argv[1])
conn = psycopg2.connect(config.database_dsn()); cur = conn.cursor()
cur.execute(\"SELECT atttypmod FROM pg_attribute WHERE attrelid = to_regclass('public.chunks') AND attname = 'embedding'\")
row = cur.fetchone(); current = int(row[0]) if row and row[0] and row[0] > 0 else None
$1"
}

case "$MODE" in
status)
  rag_db "out = {'chunksVector': current}
if current is not None:
    cur.execute('SELECT count(*), count(embedding) FROM chunks'); out['chunks'], out['embedded'] = cur.fetchone()
cur.execute(\"SELECT to_regclass('public.rag_schema') IS NOT NULL\")
if cur.fetchone()[0]:
    cur.execute('SELECT version, embedding_model, embedding_dimensions FROM rag_schema ORDER BY version'); out['ragSchema'] = cur.fetchall()
cur.execute('SELECT count(*) FROM documents'); out['documents'] = cur.fetchone()[0]
print(json.dumps(out))" | redact
  ;;
drop)
  [ "$YES" = 1 ] || { [ -t 0 ] && read -r -p "DROP TABLE chunks in the rag-api database of $AXLE_NS (re-embedded by the forced indexer run)? [y/N] " a && [ "$a" = y ]; } \
    || die "not confirmed (pass --yes)"
  out=$(rag_db "if current == dims:
    print(json.dumps({'dropped': False, 'chunksVector': current, 'reason': 'already at the target dimensions'}))
else:
    cur.execute('DROP TABLE IF EXISTS chunks'); conn.commit()
    print(json.dumps({'dropped': current is not None, 'previousVector': current, 'targetVector': dims}))")
  log "drop: $out"
  ;;
render|unset)
  FILE="$FLEET_DIR/spokes/$SLUG/modules.yaml"; VALS="$FLEET_DIR/spokes/$SLUG/values.yaml"
  [ -f "$FILE" ] && [ -f "$VALS" ] || die "no $FILE or $VALS (--fleet-dir: the target fleet checkout)"
  python3 -c "import yaml,sys; sys.exit(0 if any(m.get('name')=='rag-api' for m in (yaml.safe_load(open(sys.argv[1])) or {}).get('modules') or []) else 1)" "$FILE" \
    || die "spokes/$SLUG/modules.yaml has no rag-api entry"
  if [ "$MODE" = render ]; then
    step "RAG embedding switch for '$SLUG' ($PROVIDER): $MODEL at $DIMS dimensions, memorySearch on $MEM_MODEL"
    python3 "$LIB_DIR/modules-restore.py" "$FILE" rag-api setkv embedding.model "$MODEL"
    python3 "$LIB_DIR/modules-restore.py" "$FILE" rag-api setkv embedding.dimensions "$DIMS"
    python3 "$LIB_DIR/modules-restore.py" "$FILE" rag-api setkv embedding.sendDimensions true
    python3 "$LIB_DIR/modules-restore.py" "$FILE" rag-api setkv indexer.forceReindex true
    python3 "$LIB_DIR/yaml-set.py" "$VALS" gateway.memory.search.model "$MEM_MODEL"
    msg="rag($SLUG): embeddings on $MODEL at $DIMS dimensions, forced re-index"
  else
    python3 "$LIB_DIR/modules-restore.py" "$FILE" rag-api setkv indexer.forceReindex false
    msg="rag($SLUG): forceReindex off after the re-index"
  fi
  python3 - "$FILE" "$VALS" <<'PY'
import sys, yaml
for f in sys.argv[1:]:
    yaml.safe_load(open(f))  # the text edits must leave valid YAML
PY
  { git -C "$FLEET_DIR" --no-pager diff --stat -- "spokes/$SLUG" 2>/dev/null || true; } | redact >&2
  if [ "$PR" = 1 ]; then fleet_pr "migrate/$SLUG-rag-$MODE-$TS" "$msg" "$REPO" "spokes/$SLUG/modules.yaml" "spokes/$SLUG/values.yaml"; fi
  if [ "$MODE" = render ]; then log "next: rag-reindex.sh $SLUG --drop --dimensions $DIMS right before the merge; after the indexer run, rag-reindex.sh $SLUG --unset --pr"; fi
  ;;
esac
