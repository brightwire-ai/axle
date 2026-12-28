#!/usr/bin/env bash
# import-modules.sh <slug> [--modules <ts-dir>] [--only <planka,twenty,...>] [--pvc] [--dry-run] [--pr] [--unset]
#                         [--provider gcp|azure] [--fleet-dir <fleet checkout>] [--repo <owner/name>]
#
# Restores module data exported by export-modules.sh into the Axle spoke, by data contract:
#
#   databases   the module chart's own restore hook: the legacy dump (pg_dump plain, gzip) is uploaded
#               as <backups URL>/<slug>/modules/<name>/legacy-<ts>.sql.gz (sidecar.backupBucket of the target
#               fleet values: gs://<bucket> or az://<account>/<slug>-backups; lib/objects.sh writes a .sha256
#               beside it that the module restore hook verifies) and the
#               fleet entry gets `values.restore.fromObject: <that object>` for ONE sync (Sync hook wave
#               -2 drops and replays the schema as the module role, then the migration hook runs, then
#               verify). The tool renders the modules.yaml change and, with --pr, opens the fleet PR
#               (merge protocol: update-branch when BEHIND, squash when CLEAN). After the sync is
#               Synced/Healthy the same tool run with `--unset` removes restore.fromObject (second PR).
#               Ad-hoc psql from the operator seat is deliberately not used: the restore must run inside
#               the tenant boundary as the module identity (PRD M4).
#               Every dump passes through lib/sanitize-dump.py before the upload (`gcloud sql export`
#               output carries \restrict guards and GRANTs to cloudsqlsuperuser that the hook's
#               `psql -v ON_ERROR_STOP=1` as the module role cannot replay); the clean copy is what the
#               hook fetches. Dump names in <ts-dir>: planka, twenty, mattermost, open-webui, rag
#               (module rag-api; chunk vectors are nulled, the corpus is re-embedded on Axle: README 5, and
#               chunks.embedding is declared at the target entry's embedding.dimensions so the schema hook
#               accepts the restored table: Azure 1,536 vs the GKE 768),
#               akaunting (MySQL; the legacy table prefix is detected and set as database.prefix),
#               documenso (the module's server migrates the schema forward at start; its uploads
#               bucket is copied by export-modules.sh --buckets, docs/runbooks/documenso.md).
#   --pvc       tar stream of the exported PVC archive into the running module pod's mount (the module
#               chart's PVC subPath), through kubectl exec -i (planka: /app/public/..., twenty:
#               /app/.local-storage). Requires the module pod to be Running; ownership follows the pod uid.
#
# --provider azure (plan unit A12): the restore object must be an az:// URL (the target's Blob container), uploaded
# with azcopy --put-md5; no gcloud. --fleet-dir is the target fleet checkout (the customer's fleet repo; default
# $FLEET_DIR); with --pr and --repo <owner/name> the branch is pushed to that checkout's origin and the PR is
# opened there with gh.
#
# Never touches the legacy project. Idempotent: re-running with the same object is a no-op PR.
# shellcheck disable=SC2015  # `check && res PASS || res FAIL` is the report idiom: res always succeeds
# shellcheck disable=SC2016  # the sh -c scripts run in the pod; their $VARS expand there, not here
set -euo pipefail
. "$(dirname "$0")/lib/common.sh"
. "$(dirname "$0")/lib/objects.sh"
require_slug "${1:-}"; shift || true
MODS=""; ONLY=""; DO_PVC=0; DRY=0; PR=0; UNSET=0; REPO=""
while [ $# -gt 0 ]; do case "$1" in
  --modules) MODS="$2"; shift 2 ;;
  --only) ONLY="$2"; shift 2 ;;
  --pvc) DO_PVC=1; shift ;;
  --dry-run) DRY=1; shift ;;
  --pr) PR=1; shift ;;
  --unset) UNSET=1; shift ;;
  --provider) set_provider "$2"; shift 2 ;;
  --fleet-dir) FLEET_DIR="$2"; shift 2 ;;
  --repo) REPO="$2"; shift 2 ;;
  *) die "unknown flag $1" ;;
esac; done
need kubectl python3 jq git
if [ "$PROVIDER" = azure ]; then need az azcopy; else need gcloud; fi
MODS="${MODS:-$(latest_dir modules)}"; [ -d "$MODS" ] || die "no module export (run export-modules.sh $SLUG --execute)"
FILE="$FLEET_DIR/spokes/$SLUG/modules.yaml"; [ -f "$FILE" ] || die "no $FILE (run provision-spoke.sh $SLUG)"
want() { [ -z "$ONLY" ] && return 0; local w; for w in ${ONLY//,/ }; do [ "$w" = "$1" ] && return 0; [ "$1" = rag-api ] && [ "$w" = rag ] && return 0; done; return 1; }
step "module data import for '$SLUG' from $MODS ($([ $UNSET = 1 ] && echo UNSET restore || echo SET restore))"

# ---- databases: upload + restore.fromObject in modules.yaml ------------------------------------------
changed=0
for mod in planka twenty mattermost open-webui rag-api akaunting documenso; do
  want "$mod" || continue
  dumpname=$mod; [ "$mod" = rag-api ] && dumpname=rag
  python3 -c "import yaml,sys; ms=yaml.safe_load(open('$FILE'))['modules']; sys.exit(0 if any(m['name']=='$mod' for m in ms) else 1)" || continue
  if [ "$UNSET" = 1 ]; then
    python3 "$LIB_DIR/modules-restore.py" "$FILE" "$mod" unset
    changed=1; continue
  fi
  dump="$MODS/$dumpname.sql.gz"; [ -f "$dump" ] || { warn "$mod: no dump $dumpname.sql.gz in $MODS"; continue; }
  obj=$(cat "$MODS/$mod.restore-object" 2>/dev/null || true)
  if [ -z "$obj" ]; then
    obj="$(tenant_object_url "$SLUG" backups)/$SLUG/modules/$mod/legacy-$(basename "$MODS").sql.gz"
    [ "$PROVIDER" != azure ] || [[ "$obj" == az://* ]] || die "$mod: restore object $obj is not az:// (target fleet sidecar.backupBucket)"
    clean="$MODS/$dumpname.clean.sql.gz"; san=(--in "$dump" --out "$clean")
    [ "$mod" = akaunting ] && san+=(--mysql)
    # Azure Flexible Server: CREATE EXTENSION is admin-only even when installed; the provisioning Job created them
    [ "$PROVIDER" = azure ] && [ "$mod" != akaunting ] && san+=(--drop-create-extension)
    if [ "$mod" = rag-api ]; then
      san+=(--null-column public.chunks:embedding)
      # the target entry's embedding.dimensions (chart default 768); a restored chunks table of another dimension
      # makes the rag-api schema hook refuse the same sync, so the nulled column is declared at the target's size
      want_dims=$(python3 -c "import yaml,sys; ms=yaml.safe_load(open('$FILE'))['modules']; e=[m for m in ms if m['name']=='rag-api'][0]; print((((e.get('values') or {}).get('embedding') or {}).get('dimensions')) or 768)")
      dump_dims=$(gzip -dc "$dump" | sed -n '/^CREATE TABLE public\.chunks (/,/^);/s/^[[:space:]]*embedding \(public\.\)\{0,1\}vector(\([0-9]*\)).*/\2/p' | head -1)
      if [ -n "$dump_dims" ] && [ "$dump_dims" != "$want_dims" ]; then
        san+=(--retarget-vector "public.chunks:embedding:$want_dims")
        log "rag-api: chunks.embedding vector($dump_dims) in the dump, vector($want_dims) on the target: retargeted (vectors are nulled; rag-reindex.sh re-embeds)"
      fi
    fi
    python3 "$LIB_DIR/sanitize-dump.py" "${san[@]}" 2>&1 | redact >&2
    if [ "$DRY" = 1 ]; then log "dry-run: would upload $clean -> $obj"; else obj_put "$clean" "$obj" && echo "$obj" > "$MODS/$mod.restore-object" && log "uploaded $obj (+ .sha256)"; fi
  fi
  python3 "$LIB_DIR/modules-restore.py" "$FILE" "$mod" set "$obj"
  if [ "$mod" = akaunting ]; then # legacy table prefix (DB_PREFIX, e.g. et1_): the chart default would not see the restored tables
    prefix=$(gunzip -c "$dump" | grep -m1 -oE 'CREATE TABLE `[a-z0-9]+_migrations`' | sed -E 's/.*`([a-z0-9]+_)migrations`/\1/' || true)
    [ -n "$prefix" ] && python3 "$LIB_DIR/modules-restore.py" "$FILE" "$mod" setkv database.prefix "$prefix"
  fi
  changed=1
  # PVC
  if [ "$DO_PVC" = 1 ] && [ -f "$MODS/$mod-pvc.tar.gz" ] && [ "$DRY" != 1 ]; then
    pod=$(axle_kubectl -n "$AXLE_NS" get pod -l "axle.dev/module=$mod,axle.dev/module-hook!=true" --field-selector=status.phase=Running -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' 2>/dev/null | head -1 || true)
    if [ -n "$pod" ]; then
      mp=$(axle_kubectl -n "$AXLE_NS" get pod "$pod" -o json | jq -r '[.spec.containers[] | .volumeMounts[]? | select(.name | test("storage|data|local"))] | .[0].mountPath // empty')
      if [ -n "$mp" ]; then
        gunzip -c "$MODS/$mod-pvc.tar.gz" | axle kubectl -n "$AXLE_NS" exec -i "$pod" -c "$mod" -- tar -C "$mp" -xf - && log "$mod PVC restored into $pod:$mp" || warn "$mod PVC stream failed (image without tar? use the module-tools Job variant in the runbook)"
      fi
    else warn "$mod: no running module pod for the PVC restore (module not yet installed?)"; fi
  fi
done
[ "$changed" = 1 ] || { log "nothing to change"; exit 0; }
git -C "$FLEET_DIR" --no-pager diff --stat -- "spokes/$SLUG/modules.yaml" | redact >&2
if [ "$PR" = 1 ] && [ "$DRY" != 1 ]; then
  fleet_pr "migrate/$SLUG-restore-$([ $UNSET = 1 ] && echo unset || echo set)-$TS" \
    "migrate($SLUG): $([ $UNSET = 1 ] && echo 'unset module restore.fromObject after the restore sync' || echo 'restore module dumps through the module restore hooks')" \
    "$REPO" "spokes/$SLUG/modules.yaml"
fi
log "next: merge the PR, wait for Application spoke-$SLUG-<module> Synced/Healthy (restore -> migrate -> verify), then re-run with --unset --pr"
