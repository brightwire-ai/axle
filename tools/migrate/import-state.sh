#!/usr/bin/env bash
# import-state.sh <slug> [--state <snapshot-dir>] [--converted <dir>] [--dry-run] [--restart] [--no-overlay]
#                        [--image <digest-pinned tools image>] [--keep-job] [--provider gcp|azure]
#                        [--fleet-dir <fleet checkout>] [--from-backup <state-*.tar.gz URL>|latest]
#
# --provider (default $AXLE_CLOUD_PROVIDER, else gcp; plan unit A12) picks the target's secret store for the hub
# token (Secret Manager or Key Vault platform--control-api--HUB_TOKEN) and the Job placement: on azure (AKS) the
# Job carries a required node affinity on the gateway pod's node (IMPORT_AFFINITY=pod keeps the pod-affinity
# form). --fleet-dir is the TARGET fleet checkout (any fleet repo; default $FLEET_DIR): the tools image comes from
# its spokes/<slug>/modules.yaml (tools.image, an ACR digest after the A6 import), then any other spoke's.
#
# --from-backup restores a sidecar backup instead of a staged export: <url> is a state-*.tar.gz (gs:// or az://)
# written by services/sidecar/src/backup.js, `latest` the newest one under <backups URL>/<slug>/. The archive is
# verified against the bytes and sha256 of its state-*.manifest.json before anything is staged; its trees
# (overlay, workspace, memory, tenant-skills, mempalace) are copied back verbatim.
#
# A snapshot exported with `export-state.sh --source axle` (manifest "source": "axle") is an Axle spoke's own
# state: its mempalace/ tree (live palace and palace-legacy) and runtime/cron (user cron jobs) land at the same
# PVC paths, and without a converted overlay the snapshot's own overlay files are used.
#
# Copies the staged legacy state (export-state.sh + convert-overlay.py) into the Axle spoke's state
# PVC and records an import map used by test-spoke.sh for the sha256 parity check.
#
# Transport: a one-off, digest-pinned Job in spoke-<slug> that mounts the state PVC read-write and
# sleeps; the tool sends a compressed tar in verified chunks over `kubectl exec -i`, verifies every
# chunk and the extracted files with sha256sum inside the
# pod, and deletes the Job. Why a Job: the gateway container has no shell, and the runtime sidecar
# mounts /state read-only except overlay/ and tokens/ (PRD 10.2). Why the same node: the PVC is
# ReadWriteOnce, so the Job pod carries a required pod affinity to the gateway pod (hostname topology;
# Autopilot forbids node affinity on kubernetes.io/hostname). The Job
# satisfies the tenant admission policies (digest image, limits, no SA token, non-root uid 1000,
# read-only root, no host access) and is unknown to Argo (not pruned). Fallback when the node is full:
# fleet PR `gateway.replicas: 0` for the duration of the import (documented in the runbook); the tool then
# runs the Job on any node with the detached volume (no pod affinity) and prunes the legacy per-workspace
# setup state (.openclaw/workspace-state.json) that OpenClaw >= 2026.9 refuses to boot on.
# The overlay (rw for the sidecar) is written through the sidecar last, keeping .prev copies.
#
# Layout written (PVC subPaths -> gateway mounts under /home/node/.openclaw):
#   overlay/{agents,accounts,bindings,mcp}.local.json5   converted overlay (replaces the seeded files)
#   workspace/                                            legacy workspace/ (SOUL, IDENTITY, MEMORY.md,
#                                                         memory/, documents, assets, scripts)
#   workspace/personas/<id>/                              legacy agents/<id>/workspace/ (identity + memory)
#   workspace/legacy-agent-config/<id>/models.json        legacy per-persona model files (reference only)
#   tenant-skills/<name>/                                 class 3 skills (apply drop decisions first by
#                                                         removing the directory from the staging tree)
#   mempalace/palace-legacy/                              the legacy MemPalace palace, parked read-only behind
#                                                         the chart's `mempalace-legacy` server
#                                                         (gateway.memory.mempalace.legacy.enabled: true,
#                                                         docs/runbooks/agent-memory.md 9.2); the live palace
#                                                         mempalace/palace starts clean. After the import run
#                                                         `mempalace repair` in the gateway container when the
#                                                         legacy export lacks its HNSW segment directories.
#   runtime/state/gmail-ingest/                           gmail-ingest state (OPENCLAW_STATE_DIR/state)
# Class 4 (indexes) is not imported: memorySearch re-indexes on the new embedding model. Class 5 is
# never imported.
#
# Idempotent: tar overwrites files with the same path, except date-named memory and dreaming
# notes and DREAMS.md that the target already has (#1264). Those stay, and the incoming
# bytes land beside them as <name>.source. --restart sends a `restart` directive through
# the Control API (hub token from Secret Manager or Key Vault, never printed) so the gateway boots on the imported
# overlay and re-indexes memory.
# shellcheck disable=SC2016  # the sh -c scripts run in the pod; their $VARS expand there, not here
set -euo pipefail
# Prevent macOS bsdtar from synthesizing or restoring AppleDouble ._* metadata entries (#1264).
export COPYFILE_DISABLE=1
TAR_OPTS=(--exclude='._*')
case "$(tar --version 2>/dev/null || true)" in
  *bsdtar*) TAR_OPTS+=(--no-mac-metadata) ;;
esac
. "$(dirname "$0")/lib/common.sh"
. "$(dirname "$0")/lib/objects.sh"
require_slug "${1:-}"; shift || true
SNAP=""; CONV=""; DRY=0; RESTART=0; OVERLAY=1; IMAGE="${IMPORT_IMAGE:-}"; KEEP=0; FROM_BACKUP=""
STATE_HOME=/home/node/.openclaw   # gateway mounts of the state PVC (charts/axle-spoke)
while [ $# -gt 0 ]; do case "$1" in
  --state) SNAP="$2"; shift 2 ;;
  --converted) CONV="$2"; shift 2 ;;
  --dry-run) DRY=1; shift ;;
  --restart) RESTART=1; shift ;;
  --no-overlay) OVERLAY=0; shift ;;
  --image) IMAGE="$2"; shift 2 ;;
  --keep-job) KEEP=1; shift ;;
  --provider) set_provider "$2"; shift 2 ;;
  --fleet-dir) FLEET_DIR="$2"; shift 2 ;;
  --from-backup) FROM_BACKUP="$2"; shift 2 ;;
  *) die "unknown flag $1" ;;
esac; done
need kubectl tar gzip split sha256sum python3 jq
SAFE_EXTRACT="$LIB_DIR/safe_extract.py"
safe_extract() { # <archive> <dest>
  python3 "$SAFE_EXTRACT" "$1" "$2" || die "archive $1 contains an unsafe member"
}
safe_copy_tree() { # <src-dir> <dest-dir> [tar create options...]
  local src=$1 dest=$2 tmp
  shift 2
  tmp=$(mktemp)
  tar -C "$src" "${TAR_OPTS[@]}" "$@" -cf "$tmp" . || { rm -f "$tmp"; die "cannot archive $src"; }
  mkdir -p "$dest"
  if ! python3 "$SAFE_EXTRACT" "$tmp" "$dest"; then
    rm -f "$tmp"
    die "archive $src contains an unsafe member"
  fi
  rm -f "$tmp"
}
[ "$PROVIDER" = azure ] && [ "$RESTART" = 1 ] && need az
SRC_KIND=legacy
if [ -n "$FROM_BACKUP" ]; then
  SRC_KIND=backup
else
  SNAP="${SNAP:-$(latest_dir state)}"; [ -d "$SNAP/tree" ] || die "no state snapshot (run export-state.sh $SLUG)"
  [ "$(jq -r '.source // "legacy"' "$SNAP/manifest.json" 2>/dev/null)" = axle ] && SRC_KIND=axle
  CONV="${CONV:-$WORK/converted}"
  if [ ! -d "$CONV/overlay" ]; then
    [ "$SRC_KIND" = axle ] || [ "$OVERLAY" = 0 ] || die "no converted overlay (run convert-overlay.py $SLUG)"
    CONV=""   # an Axle snapshot carries Axle overlay files already
  fi
fi
if [ "$DRY" = 1 ]; then POD=$(axle_gateway_pod 2>/dev/null || echo "(none)"); NODE="(dry-run)"; PVC="(dry-run)"; else
if POD=$(axle_gateway_pod 2>/dev/null); then
  NODE=$(axle_kubectl -n "$AXLE_NS" get pod "$POD" -o jsonpath='{.spec.nodeName}')
  PVC=$(axle_kubectl -n "$AXLE_NS" get pod "$POD" -o json | jq -r '[.spec.volumes[] | select(.persistentVolumeClaim) | .persistentVolumeClaim.claimName][0]')
else
  # Fallback (runbook step 6): gateway scaled to 0 by a fleet PR; the RWO volume is free, so the Job may run on
  # any node. PVC name from the gateway Deployment; the sidecar is absent, so the overlay is written directly.
  POD=""; NODE="(any; gateway at 0 replicas)"
  PVC=$(axle_kubectl -n "$AXLE_NS" get deploy gateway -o json 2>/dev/null | jq -r '[.spec.template.spec.volumes[] | select(.persistentVolumeClaim) | .persistentVolumeClaim.claimName][0] // empty')
  [ -n "$PVC" ] || die "no running gateway pod and no gateway Deployment with a PVC in $AXLE_NS"
  [ "$(axle kubectl -n "$AXLE_NS" get pods -l axle.dev/component=gateway -o name 2>/dev/null | awk 'END { print NR }')" -eq 0 ] || die "gateway pods exist but none is Running (crash loop?); wait or scale to 0 for the import window"
  warn "no gateway pod: importing with the volume detached (gateway.replicas=0 fallback)"
fi
fi
[ -n "$IMAGE" ] || IMAGE=$(python3 - "$FLEET_DIR" "$SLUG" <<'PY'
import glob, os, sys, yaml
fleet, slug = sys.argv[1:3]
own = os.path.join(fleet, 'spokes', slug, 'modules.yaml')
for f in [own] + sorted(f for f in glob.glob(f"{fleet}/spokes/*/modules.yaml") if f != own):
    if not os.path.exists(f):
        continue
    for m in (yaml.safe_load(open(f)) or {}).get('modules', []) or []:
        img = ((m.get('values') or {}).get('tools') or {}).get('image')
        if img and '@sha256:' in img: print(img); raise SystemExit
PY
)
[[ "$IMAGE" == *@sha256:* ]] || die "need a digest-pinned tools image (--image or IMPORT_IMAGE; admission rejects tags)"
step "import state of '$SLUG' into $AXLE_NS on $PROVIDER (PVC $PVC on node $NODE; Job image $IMAGE) from ${FROM_BACKUP:-$SNAP} ($SRC_KIND)"

# ---- build the staging layout locally ---------------------------------------------------------------
STAGE="$WORK/import/$TS"; rm -rf "$STAGE"; mkdir -p "$STAGE/overlay" "$STAGE/workspace/personas" "$STAGE/workspace/legacy-agent-config" "$STAGE/tenant-skills" "$STAGE/memory" "$STAGE/runtime/state"
if [ "$SRC_KIND" = backup ]; then
  # ---- sidecar backup archive: verified against its manifest, then staged verbatim --------------------------
  BK="$WORK/import/backup-$TS"; mkdir -p "$BK"
  if [ "$FROM_BACKUP" = latest ]; then
    base="$(tenant_object_url "$SLUG" backups)/$SLUG"
    key=$(obj_ls "$base" | grep -E '^state-[^/]*\.tar\.gz$' | sort | tail -1 || true)
    [ -n "$key" ] || die "no state-*.tar.gz under $base/"
    FROM_BACKUP="$base/$key"
  fi
  case "$FROM_BACKUP" in gs://*/*.tar.gz|az://*/*/*.tar.gz) ;; *) die "--from-backup must be a gs:// or az:// state-*.tar.gz URL (or latest)" ;; esac
  obj_get "${FROM_BACKUP%.tar.gz}.manifest.json" "$BK/manifest.json" || die "no manifest beside $FROM_BACKUP"
  obj_get "$FROM_BACKUP" "$BK/state.tar.gz" || die "cannot read $FROM_BACKUP"
  want=$(jq -r '.sha256 // empty' "$BK/manifest.json"); bytes=$(jq -r '.bytes // empty' "$BK/manifest.json")
  have=$(sha256sum "$BK/state.tar.gz" | cut -d' ' -f1)
  [ -n "$want" ] && [ "$want" = "$have" ] || die "backup sha256 $have does not match its manifest (${want:-none})"
  [ -z "$bytes" ] || [ "$bytes" = "$(stat -c %s "$BK/state.tar.gz")" ] || die "backup size does not match its manifest ($bytes bytes)"
  log "backup verified: $FROM_BACKUP sha256 $have, trees $(jq -c '.trees' "$BK/manifest.json")"
  safe_extract "$BK/state.tar.gz" "$STAGE"
  rm -rf "$BK"
  [ "$OVERLAY" = 1 ] || rm -rf "$STAGE/overlay"
else
T="$SNAP/tree"
[ -d "$T/workspace" ] && safe_copy_tree "$T/workspace" "$STAGE/workspace" --exclude=./skills --exclude=./tmp --exclude=./node_modules --exclude=./personas --exclude=./legacy-agent-config
for a in "$T"/agents/*/; do
  [ -d "$a" ] || continue; id=$(basename "$a")
  [ -d "$a/workspace" ] && { mkdir -p "$STAGE/workspace/personas/$id"; safe_copy_tree "$a/workspace" "$STAGE/workspace/personas/$id" --exclude=./skills --exclude=./tmp --exclude=./node_modules; }
  [ -f "$a/agent/models.json" ] && { mkdir -p "$STAGE/workspace/legacy-agent-config/$id"; cp "$a/agent/models.json" "$STAGE/workspace/legacy-agent-config/$id/"; }
done
if [ -d "$T/workspace/skills" ] && [ -s "$SNAP/tenant-skills.txt" ]; then
  while read -r sk; do [ -n "$sk" ] && [ -d "$T/workspace/skills/$sk" ] && { mkdir -p "$STAGE/tenant-skills/$sk"; safe_copy_tree "$T/workspace/skills/$sk" "$STAGE/tenant-skills/$sk"; }; done < "$SNAP/tenant-skills.txt"
fi
if [ "$SRC_KIND" = axle ]; then
  # An Axle spoke's own state: the mempalace subPath (live palace, palace-legacy, config), user crons and the
  # memory tree go back to the same PVC paths; class 4 indexes were never exported.
  for d in mempalace runtime/cron memory; do
    [ -d "$T/$d" ] && { mkdir -p "$STAGE/$d"; safe_copy_tree "$T/$d" "$STAGE/$d"; }
  done
  [ -d "$T/runtime/cron" ] && log "user cron jobs staged at runtime/cron (crons-import.sh converges the declared ones afterwards)"
# The legacy palace is a *legacy* plane: chart convention <state>/mempalace/palace-legacy behind the read-only
# `mempalace-legacy` MCP server; nothing reads memory/mempalace (first brightwire import landed it there and the
# live server saw an empty palace). The legacy tree's EXCLUDE_AGENTS.md and any config travel beside it.
elif [ -d "$T/mempalace/palace" ]; then
  mkdir -p "$STAGE/mempalace/palace-legacy"; safe_copy_tree "$T/mempalace/palace" "$STAGE/mempalace/palace-legacy"
  for f in "$T"/mempalace/*.md; do [ -f "$f" ] && cp -p "$f" "$STAGE/mempalace/"; done
  log "legacy palace staged as mempalace/palace-legacy: set gateway.memory.mempalace.legacy.enabled: true in the spoke values"
  if ! find "$T/mempalace/palace" -mindepth 1 -maxdepth 1 -type d -regextype posix-extended -regex '.*/[0-9a-f-]{36}$' | grep -q .; then
    log "WARNING: the legacy palace carries no live HNSW segment directory (only *.drift-* copies?): after the import run" \
        "'/opt/mempalace/bin/mempalace --palace $STATE_HOME/mempalace/palace-legacy repair --yes' in the gateway container"
  fi
fi
# OpenClaw injects each bootstrap file up to agents.defaults.bootstrapMaxChars (20000) and all of them up to
# bootstrapTotalMaxChars (60000); a longer file is truncated at every turn ("workspace bootstrap file AGENTS.md is
# 22314 chars (limit 20000); truncating", brightwire main). Report, and point at the lossless chart knob.
python3 - "$STAGE/workspace" <<'PY' || true
import os, sys
ws = sys.argv[1]; names = ("AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md", "TOOLS.md", "HEARTBEAT.md", "MEMORY.md")
for d in [ws] + sorted(os.path.join(ws, "personas", p) for p in os.listdir(os.path.join(ws, "personas")) if os.path.isdir(os.path.join(ws, "personas", p))):
    sizes = {n: len(open(os.path.join(d, n), errors="replace").read()) for n in names if os.path.isfile(os.path.join(d, n))}
    big = {n: c for n, c in sizes.items() if c > 20000}; total = sum(sizes.values())
    if big or total > 60000:
        rel = os.path.relpath(d, ws)
        print(f"[import-state] WARNING: bootstrap files in workspace/{rel}: {', '.join(f'{n}={c}' for n, c in big.items()) or 'none'} over 20000 chars; total {total}/60000."
              f" OpenClaw truncates them: set gateway.agents.bootstrapMaxChars (and bootstrapTotalMaxChars) in the spoke values (lossless) or split the file.")
PY
[ -d "$T/state/gmail-ingest" ] && { mkdir -p "$STAGE/runtime/state/gmail-ingest"; safe_copy_tree "$T/state/gmail-ingest" "$STAGE/runtime/state/gmail-ingest"; }
if [ "$OVERLAY" = 1 ]; then
  if [ -n "$CONV" ]; then cp "$CONV"/overlay/*.local.json5 "$STAGE/overlay/"
  else for f in "$T"/*.local.json5; do [ -f "$f" ] && cp "$f" "$STAGE/overlay/"; done; fi
fi
fi
# Legacy per-workspace setup state (.openclaw/workspace-state.json, openclaw-workspace-state.json) is class 4:
# OpenClaw >= 2026.9 refuses to start on it ("Legacy workspace setup state requires migration"; finding on
# the first brightwire import) and regenerates it. Never staged; pruned in the pod below.
find "$STAGE" \( -name openclaw-workspace-state.json -o -path '*/.openclaw/workspace-state.json' -o -name '*.attested' -o -name '*.doctor-importing' -o -name '._*' \) -type f -delete
find "$STAGE" -type d -empty -delete; mkdir -p "$STAGE/overlay"
# A live target has been writing its own daily notes since the first import. Do not replace them.
if [ -n "${POD:-}" ] && [ "$POD" != "(none)" ]; then
  note_existing=$(mktemp)
  if python3 "$LIB_DIR/memory_notes.py" candidates "$STAGE" | axle_kubectl -n "$AXLE_NS" exec -i "$POD" -c sidecar -- sh -c 'while IFS= read -r rel; do case "$rel" in *..*|/*|*"'"'"'*) continue;; esac; [ -n "$rel" ] && [ -f "/state/$rel" ] && printf "%s\n" "$rel"; done' > "$note_existing" 2>/dev/null; then
    kept=$(python3 "$LIB_DIR/memory_notes.py" apply "$STAGE" "$note_existing" | tr '\n' ' ' || true)
    [ -z "$kept" ] || log "kept target memory notes (incoming bytes saved as .source): $kept"
  fi
  rm -f "$note_existing"
fi
( cd "$STAGE" && find . -type f -print0 | sort -z | xargs -0 sha256sum ) > "$WORK/import/manifest-$TS.sha256"
ln -sfn "$WORK/import/manifest-$TS.sha256" "$WORK/import/manifest.sha256"
python3 - "$STAGE" "$WORK/import/import-map.json" "$TS" <<'PY'
import json, os, sys
stage, out, ts = sys.argv[1:4]
m = {"snapshot": ts, "trees": {}}
for top in sorted(os.listdir(stage)):
    n = b = 0
    for r, _d, fs in os.walk(os.path.join(stage, top)):
        for f in fs:
            fp = os.path.join(r, f)
            if os.path.islink(fp) and not os.path.exists(fp):
                continue  # dangling symlink (legacy skill links into the seeded tree); tar carries it, hashes skip it
            n += 1; b += os.path.getsize(fp)
    m["trees"][top] = {"files": n, "bytes": b}
json.dump(m, open(out, "w"), indent=1); print(json.dumps(m))
PY
log "staged $(du -sh "$STAGE" | cut -f1) in $STAGE"
if [ "$DRY" = 1 ]; then log "dry-run: no Job created, nothing copied"; exit 0; fi

# ---- one-off import Job on the gateway's node ---------------------------------------------------------
JOB="axle-migrate-import-$(date -u +%H%M%S)"
if [ -n "$POD" ]; then TOL=$(axle_kubectl -n "$AXLE_NS" get pod "$POD" -o json | jq -c '.spec.tolerations // []');
else TOL=$(axle_kubectl -n "$AXLE_NS" get deploy gateway -o json | jq -c '.spec.template.spec.tolerations // []'); fi
# Autopilot forbids node affinity on kubernetes.io/hostname; with a running gateway pod the Job co-locates
# through pod affinity on the hostname topology (same RWO volume); with the gateway at 0 replicas any node works.
# AKS admits node affinity: the Job is pinned to the gateway pod's node by name (pod affinity stays the fallback,
# IMPORT_AFFINITY=pod, for a node name that is not known).
if [ -n "$POD" ] && [ "$PROVIDER" = azure ] && [ "${IMPORT_AFFINITY:-node}" != pod ] && [[ "$NODE" =~ ^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$ ]]; then
  AFFINITY="      affinity:
        nodeAffinity:
          requiredDuringSchedulingIgnoredDuringExecution:
            nodeSelectorTerms:
              - matchExpressions:
                  - { key: kubernetes.io/hostname, operator: In, values: [\"$NODE\"] }"
elif [ -n "$POD" ]; then
  AFFINITY='      affinity:
        podAffinity:
          requiredDuringSchedulingIgnoredDuringExecution:
            - topologyKey: kubernetes.io/hostname
              labelSelector:
                matchLabels: { axle.dev/component: gateway }'
else
  AFFINITY='      # no affinity: the gateway is scaled to 0 and the RWO volume is free'
fi

cat > "$WORK/import/job-$TS.yaml" <<EOF
apiVersion: batch/v1
kind: Job
metadata:
  name: $JOB
  namespace: $AXLE_NS
  labels: { axle.dev/component: migrate-import, axle.dev/tenant: $SLUG }
spec:
  backoffLimit: 0
  ttlSecondsAfterFinished: 600
  template:
    metadata:
      labels: { axle.dev/component: migrate-import, axle.dev/tenant: $SLUG }
    spec:
      restartPolicy: Never
      automountServiceAccountToken: false
      enableServiceLinks: false
      securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, seccompProfile: { type: RuntimeDefault } }
      tolerations: $TOL
$AFFINITY
      containers:
        - name: import
          image: $IMAGE
          command: ["sh", "-c", "trap 'exit 0' TERM; sleep 1800 & wait"]
          securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } }
          resources:
            requests: { cpu: 250m, memory: 256Mi, ephemeral-storage: 512Mi }
            limits: { cpu: 250m, memory: 256Mi, ephemeral-storage: 512Mi }
          volumeMounts:
            - { name: state, mountPath: /state }
            - { name: tmp, mountPath: /tmp }
      volumes:
        - name: state
          persistentVolumeClaim: { claimName: $PVC }
        - name: tmp
          emptyDir: { sizeLimit: 256Mi }
EOF
axle kubectl apply -f "$WORK/import/job-$TS.yaml" >/dev/null || die "Job admission failed (see policies); manifest at $WORK/import/job-$TS.yaml"
cleanup() { [ "$KEEP" = 1 ] || axle kubectl -n "$AXLE_NS" delete job "$JOB" --ignore-not-found --wait=false >/dev/null 2>&1 || true; }
trap cleanup EXIT
JP=""; for _ in $(seq 1 60); do JP=$(axle_kubectl -n "$AXLE_NS" get pod -l "job-name=$JOB" --field-selector=status.phase=Running -o jsonpath='{range .items[*]}{.metadata.name}{end}' 2>/dev/null | head -1 || true); [ -n "$JP" ] && break; sleep 5; done
[ -n "$JP" ] || { axle_kubectl -n "$AXLE_NS" get pod -l "job-name=$JOB" -o wide >&2; axle_kubectl -n "$AXLE_NS" describe pod -l "job-name=$JOB" | tail -15 >&2; die "import Job pod not Running after 5 min (node full? use the gateway.replicas=0 fallback)"; }
log "import pod $JP running on $NODE"
axle kubectl -n "$AXLE_NS" exec "$JP" -- sh -c 'test -w /state && command -v tar >/dev/null && command -v gzip >/dev/null && command -v sha256sum >/dev/null' || die "import pod cannot write /state or lacks tar/gzip/sha256sum"

# ---- stream in, verify in-pod --------------------------------------------------------------------------
archive="$WORK/import/state-$TS.tar.gz"
parts_dir="$WORK/import/parts-$TS"
remote_parts="/tmp/import-$TS"
rm -rf "$parts_dir"; mkdir -p "$parts_dir"
tar -C "$STAGE" "${TAR_OPTS[@]}" -czf "$archive" .
python3 "$SAFE_EXTRACT" --check "$archive" || die "staged archive contains an unsafe member"
split -b 1m -a 4 "$archive" "$parts_dir/part-"
axle kubectl -n "$AXLE_NS" exec "$JP" -- sh -c "rm -rf '$remote_parts' && mkdir -p '$remote_parts'"
for part in "$parts_dir"/part-*; do
  name=$(basename "$part")
  expected=$(sha256sum "$part" | awk '{print $1}')
  copied=0
  for attempt in 1 2 3 4 5; do
    if axle kubectl -n "$AXLE_NS" exec -i "$JP" -- sh -c "cat > '$remote_parts/$name' && printf '%s  %s\\n' '$expected' '$remote_parts/$name' | sha256sum -c -" < "$part"; then
      copied=1
      break
    fi
    warn "chunk $name transport or checksum failed (attempt $attempt/5); retrying"
  done
  [ "$copied" = 1 ] || die "could not copy and verify compressed import chunk $name"
done
# The overlay: keep the seeded files for rollback (.legacy-import-prev, same convention as the sidecar's .prev), taken
# before the extraction overwrites them.
[ "$OVERLAY" = 1 ] && axle kubectl -n "$AXLE_NS" exec "$JP" -- sh -c 'cd /state/overlay && for f in agents accounts bindings mcp; do [ -f $f.local.json5 ] && [ ! -f .$f.local.json5.legacy-import-prev ] && cp -p $f.local.json5 .$f.local.json5.legacy-import-prev || true; done' >/dev/null 2>&1 || true
axle kubectl -n "$AXLE_NS" exec "$JP" -- sh -c "cd /state && cat '$remote_parts'/part-* | tar -xzf - && rm -rf '$remote_parts'" || die "extracting compressed import chunks failed"
rm -rf "$parts_dir" "$archive"
pruned=$(axle kubectl -n "$AXLE_NS" exec "$JP" -- sh -c 'cd /state && find workspace \( -name openclaw-workspace-state.json -o -path "*/.openclaw/workspace-state.json" -o -name "*.attested" -o -name "*.doctor-importing" \) -type f -print -delete 2>/dev/null | wc -l' 2>/dev/null || echo 0)
# shellcheck disable=SC2012  # top-level tree names only, all plain
log "trees copied: $(ls "$STAGE" | tr '\n' ' ') (legacy workspace setup-state files pruned in the pod: $pruned)"
result=$(axle kubectl -n "$AXLE_NS" exec -i "$JP" -- sh -c 'cd /state && sha256sum -c - 2>/dev/null | awk "/: OK$/{ok++} /: FAILED/{bad++} END{printf \"ok=%d bad=%d\\n\", ok, bad}"' < "$WORK/import/manifest-$TS.sha256")
total=$(awk 'END { print NR }' "$WORK/import/manifest-$TS.sha256")
log "verification in pod: $result of $total"
grep -q "ok=$total bad=0" <<<"$result" || die "import verification failed"
jq -n --arg ts "$TS" --argjson files "$total" --arg job "$JOB" --arg node "$NODE" --arg src "${FROM_BACKUP:-$SNAP}" --arg kind "$SRC_KIND" --arg provider "$PROVIDER" \
  '{snapshot: $ts, files: $files, verified: true, job: $job, node: $node, source: $src, sourceKind: $kind, provider: $provider}' > "$WORK/import/last-import.json"
cleanup; trap - EXIT
log "import Job deleted"

if [ "$RESTART" = 1 ]; then
  step "restart directive through the Control API (hub token from $([ "$PROVIDER" = azure ] && echo Key Vault || echo Secret Manager))"
  sec_read_var platform--control-api--HUB_TOKEN HUB || die "cannot read the hub token"
  # A free local port (a stale forward on a fixed port made the forward exit and `kill` fail under set -e).
  CPORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
  DIRECTIVE_OUT=$(mktemp)
  PF=""
  cleanup_restart() { rm -f "$DIRECTIVE_OUT"; [ -n "${PF:-}" ] && kill "$PF" 2>/dev/null || true; unset HUB; }
  trap cleanup_restart EXIT
  axle kubectl -n platform port-forward svc/control-api "$CPORT:8080" >/dev/null 2>&1 & PF=$!; sleep 3
  # Token travels on curl stdin config, never on argv.
  code=$(printf 'header = "authorization: Bearer %s"\n' "$HUB" | curl -s -o "$DIRECTIVE_OUT" -w '%{http_code}' -X POST "http://127.0.0.1:$CPORT/api/tenants/$SLUG/directives" -K - -H 'content-type: application/json' \
    -d "{\"type\":\"restart\",\"reason\":\"legacy state import $TS\",\"ticket\":\"MIGRATE-$SLUG\",\"params\":{\"idleWaitSeconds\":120}}" || true)
  log "directive: HTTP $code $(jq -c '{id,status}' "$DIRECTIVE_OUT" 2>/dev/null || true)"
  cleanup_restart; trap - EXIT
fi
log "done. Next: import-modules.sh $SLUG (if modules) then test-spoke.sh $SLUG"
