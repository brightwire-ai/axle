#!/usr/bin/env bash
# export-state.sh <slug> [--skip-sessions] [--no-upload] [--no-workspace-extra] [--source legacy|axle]
#                        [--classes 1,2,3,extra,5] [--into <existing snapshot dir>] [--to <gs://|az:// prefix>]
#                        [--copy-latest-backup] [--from-latest-backup]
#
# --classes limits which class archives are (re)built; --into reuses an existing snapshot directory
# (the other classes' extracted files stay, the manifest is recomputed) so one class can be redone
# without pulling everything again.
#
# --source axle reads the state of an existing AXLE spoke through its sidecar (tar -c over /state, the whole PVC)
# with the SOURCE identity (SOURCE_KUBECONFIG / SOURCE_NS_PREFIX, default the Axle ones: the canary dry run) and
# normalises it into the same tree layout. This is the GKE-Axle source of a cross-cloud move (plan unit A12):
# PVC trees overlay, workspace (personas -> agents/<id>/workspace), memory, tenant-skills, mempalace (the
# PVC `mempalace` subPath: live palace, palace-legacy, config; kept verbatim, import-state.sh restores it as
# the live palace) and runtime/cron (user cron jobs; run logs left behind). Sessions, runtime residue and
# class 4 indexes (memory/*.sqlite, .mempalace-venv) stay out. The manifest records "source": "axle".
#
# --to <url> uploads the snapshot archive (and class 5 when present) under <url>/ (gs:// or az://, with
# .sha256 sidecars, lib/objects.sh). Default prefix: the target fleet's backups URL (tenant_object_url)
# + legacy/<ts>/ (legacy source) or migrate/<ts>/ (axle source).
#
# --from-latest-backup (axle source) does not exec into the gateway. It takes the newest
# sidecar backup (state-*.tar.gz) and copies it to the target backups prefix for
# import-state.sh --from-backup. Use it when the source gateway is already paused (#1264).
# Prefer a live export while the gateway is still running when that is still possible.
#
# --copy-latest-backup (axle source) also copies the source spoke's newest sidecar backup
# (<source backups URL>/<slug>/state-*.tar.gz and its .manifest.json, verified against the manifest sha256) to the
# same object names under the target backups URL, where import-state.sh --from-backup can restore it.
#
# Streams the tenant's OpenClaw state out of the LEGACY gateway pod (read-only: `tar -c` over
# kubectl exec) into ${MIGRATE_HOME}/<slug>/state/<ts>/ by state class, with a sha256 manifest.
#
#   class1  tenant identity/config: openclaw.json, the four *.local.json5 overlays, workspace/*.md
#           (SOUL, IDENTITY, USER, BRAND, AGENTS, HEARTBEAT, TOOLS, ...), per-persona
#           agents/<id>/workspace/*.md and agents/<id>/agent/models.json
#   class2  tenant memory: workspace/MEMORY.md, workspace/memory/, per-persona MEMORY.md and memory/,
#           the MemPalace palace directory, state/gmail-ingest
#   class3  tenant-authored skills: workspace/skills/<name> not listed in the seed manifest
#   extra   the rest of workspace/ and agents/<id>/workspace/ (documents, assets, scripts) minus
#           caches; migrated with the workspace so file references keep working
#   class4  regenerable indexes and caches (memory/*.sqlite, .mempalace-venv, codex-home, browser,
#           npm, state/openclaw.sqlite): NOT exported
#   class5  runtime residue (sessions, workspace/tmp, archive, cron, devices, identity, credentials,
#           logs): exported, credential-shaped strings redacted, archived to
#           <backups URL>/legacy/<ts>/ and never imported live
#
# Idempotent: every run writes a new timestamped snapshot and moves state/latest to it.
set -euo pipefail
. "$(dirname "$0")/lib/common.sh"
. "$(dirname "$0")/lib/objects.sh"
require_slug "${1:-}"; shift || true
SKIP_SESSIONS=0; UPLOAD=1; EXTRA=1; SOURCE=legacy; CLASSES="1,2,3,extra,5"; INTO=""; TO=""; COPY_BACKUP=0; FROM_LATEST=0
while [ $# -gt 0 ]; do case "$1" in
  --skip-sessions) SKIP_SESSIONS=1; shift ;;
  --source) SOURCE="$2"; shift 2 ;;
  --classes) CLASSES="$2"; shift 2 ;;
  --into) INTO="$2"; shift 2 ;;
  --to) TO="${2%/}"; shift 2 ;;
  --copy-latest-backup) COPY_BACKUP=1; shift ;;
  --from-latest-backup) FROM_LATEST=1; shift ;;
  --no-upload) UPLOAD=0; shift ;;
  --no-workspace-extra) EXTRA=0; shift ;;
  *) die "unknown flag $1" ;;
esac; done
case "$SOURCE" in legacy|axle) ;; *) die "--source must be legacy or axle" ;; esac
case "$TO" in ""|gs://*|az://*) ;; *) die "--to must be a gs:// or az:// prefix" ;; esac
need kubectl tar sha256sum python3 gzip
[ "$SOURCE" = legacy ] && need gcloud
[ "$COPY_BACKUP" = 0 ] || { [ "$SOURCE" = axle ] || die "--copy-latest-backup needs --source axle"; need jq; }
[ "$FROM_LATEST" = 0 ] || { [ "$SOURCE" = axle ] || die "--from-latest-backup needs --source axle"; need jq; }
# upload_snapshot <default subdir> <files...>  -> <prefix>/<files> with .sha256 sidecars (lib/objects.sh)
upload_snapshot() {
  local sub=$1 B f rc=0; shift
  rm -f "$SNAP/uploaded-to"
  B="${TO:-$(tenant_object_url "$SLUG" backups)/$sub/$TS}"
  if [ -z "$TO" ]; then
    obj_bucket_exists "$B" || rc=$?
    [ "$rc" != 2 ] || die "cannot ask whether the backup bucket of $B exists (expired login or missing permission: check the target identity); nothing uploaded"
    [ "$rc" = 0 ] || { warn "backup bucket of $B not found (tenant not provisioned in Terraform yet); archives stay local in $SNAP"; return 0; }
  fi
  step "uploading archives to $B/"
  for f in "$@"; do [ -f "$f" ] && obj_put "$f" "$B/$(basename "$f")"; done
  log "uploaded: $(obj_ls "$B" | tr '\n' ' ')"
  echo "$B" > "$SNAP/uploaded-to"
}

SNAP="${INTO:-$WORK/state/$TS}"; mkdir -p "$SNAP/tree" "$SNAP/residue"
wantc() { grep -qw "$1" <<<"${CLASSES//,/ }"; }
if [ "$SOURCE" = axle ]; then
  if [ "$FROM_LATEST" = 1 ]; then
    # The gateway may already be scaled to 0. The newest sidecar backup is the export (#1264).
    sb="$(source_object_url backups)/$SLUG"; tb="$(tenant_object_url "$SLUG" backups)/$SLUG"
    key=$(obj_src obj_ls "$sb" | grep -E '^state-[^/]*\.tar\.gz$' | sort | tail -1 || true)
    [ -n "$key" ] || die "no sidecar backup under $sb/ (--from-latest-backup does not exec into a gateway pod)"
    bk="$SNAP/source-backup"; mkdir -p "$bk"
    obj_src obj_cp "$sb/${key%.tar.gz}.manifest.json" "$bk/manifest.json"
    obj_src obj_cp "$sb/$key" "$bk/$key"
    [ "$(jq -r .sha256 "$bk/manifest.json")" = "$(sha256sum "$bk/$key" | cut -d' ' -f1)" ] || die "source backup $sb/$key does not match its manifest"
    if [ "$sb" = "$tb" ]; then warn "target backups $tb is the source prefix; backup kept at $bk/$key"
    else
      obj_put "$bk/$key" "$tb/$key"; obj_put "$bk/manifest.json" "$tb/${key%.tar.gz}.manifest.json"
      log "source backup $key copied to $tb/ (import-state.sh $SLUG --from-backup $tb/$key)"
    fi
    python3 - "$SNAP" "$key" <<'PY'
import json, os, sys, time
snap, key = sys.argv[1:]
json.dump({"snapshot": os.path.basename(snap), "source": "axle-backup", "backup": key,
           "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())},
          open(os.path.join(snap, "manifest.json"), "w"), indent=1)
PY
    set_latest "$SNAP" state
    log "done (axle source, latest backup, no gateway pod): $SNAP"
    exit 0
  fi
  # ---- Axle source: sidecar tar of the PVC trees, normalised to the legacy-shaped tree ----------------
  POD=$(src_gateway_pod) || die "no running gateway pod in source namespace $SOURCE_NS (SOURCE_KUBECONFIG)"
  step "export state of Axle spoke '$SLUG' from $SOURCE_NS/$POD (sidecar, source identity) -> $SNAP"
  # The sidecar mounts the whole PVC at /state. Palace = the `mempalace` subPath (chroma.sqlite3 is its data, so
  # only the class 4 *.sqlite index names are excluded, never *.sqlite3); user crons = runtime/cron/jobs.json.
  src_kubectl -n "$SOURCE_NS" exec "$POD" -c sidecar -- tar -C /state -cf - --ignore-failed-read \
    --exclude='*.sqlite' --exclude='*.sqlite-wal' --exclude='*.sqlite-shm' --exclude='*.sqlite-journal' \
    --exclude='.mempalace-venv' --exclude='node_modules' --exclude='runtime/cron/runs' \
    overlay workspace memory tenant-skills mempalace runtime/cron 2>/dev/null > "$SNAP/axle-state.tar" || true
  [ -s "$SNAP/axle-state.tar" ] || die "the sidecar tar of $SOURCE_NS/$POD is empty"
  T="$SNAP/tree"; mkdir -p "$T/workspace/skills"
  tar -C "$SNAP" -xf "$SNAP/axle-state.tar" 2>/dev/null || true
  for f in agents accounts bindings mcp; do [ -f "$SNAP/overlay/$f.local.json5" ] && cp "$SNAP/overlay/$f.local.json5" "$T/$f.local.json5"; done
  src_kubectl -n "$SOURCE_NS" get cm openclaw-base -o jsonpath='{.data.openclaw\.json}' > "$T/openclaw.json" 2>/dev/null || true
  [ -d "$SNAP/workspace" ] && cp -a "$SNAP/workspace/." "$T/workspace/"
  if [ -d "$T/workspace/personas" ]; then for d in "$T"/workspace/personas/*/; do [ -d "$d" ] || continue; id=$(basename "$d"); mkdir -p "$T/agents/$id"; mv "$d" "$T/agents/$id/workspace"; done; rmdir "$T/workspace/personas" 2>/dev/null || true; fi
  [ -d "$SNAP/mempalace" ] && { mkdir -p "$T/mempalace"; cp -a "$SNAP/mempalace/." "$T/mempalace/"; }
  [ -d "$SNAP/memory" ] && [ -n "$(ls -A "$SNAP/memory")" ] && { mkdir -p "$T/memory"; cp -a "$SNAP/memory/." "$T/memory/"; }
  [ -d "$SNAP/runtime/cron" ] && { mkdir -p "$T/runtime/cron"; cp -a "$SNAP/runtime/cron/." "$T/runtime/cron/"; }
  if [ -d "$SNAP/tenant-skills" ]; then for d in "$SNAP"/tenant-skills/*/; do [ -d "$d" ] || continue; cp -a "$d" "$T/workspace/skills/"; done; fi
  ls "$T/workspace/skills" 2>/dev/null > "$SNAP/tenant-skills.txt" || : > "$SNAP/tenant-skills.txt"
  rm -rf "$SNAP/overlay" "$SNAP/workspace" "$SNAP/memory" "$SNAP/tenant-skills" "$SNAP/mempalace" "$SNAP/runtime" "$SNAP/axle-state.tar"
  ( cd "$T" && find . -type f -print0 | sort -z | xargs -0 -r sha256sum ) > "$SNAP/manifest.sha256"
  python3 - "$SNAP" <<'PY'
import json, os, sys, time
snap = sys.argv[1]; tree = os.path.join(snap, 'tree'); n = b = 0; trees = {}
for r, _d, fs in os.walk(tree):
    for f in fs:
        p = os.path.join(r, f)
        if os.path.islink(p) and not os.path.exists(p):
            continue
        rel = os.path.relpath(p, tree).split(os.sep)
        top = rel[0] if len(rel) > 1 else 'overlay'
        if top == 'runtime':
            top = 'runtime/cron'
        s = os.path.getsize(p); n += 1; b += s
        t = trees.setdefault(top, {"files": 0, "bytes": 0}); t["files"] += 1; t["bytes"] += s
json.dump({"snapshot": os.path.basename(snap), "source": "axle", "generatedAt": time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
           "classes": {"tree": {"files": n, "bytes": b}}, "trees": trees, "tree_files": n,
           "tenant_skills": [l.strip() for l in open(os.path.join(snap, 'tenant-skills.txt')) if l.strip()]}, open(os.path.join(snap, 'manifest.json'), 'w'), indent=1)
print(json.dumps({"files": n, "bytes": b, "trees": sorted(trees)}))
PY
  [ -f "$T/mempalace/palace/chroma.sqlite3" ] || [ ! -d "$T/mempalace/palace" ] || warn "the palace carries no chroma.sqlite3 (empty palace?)"
  if [ "$UPLOAD" = 1 ]; then
    tar -czf "$SNAP/state-classes.tar.gz" -C "$SNAP" tree manifest.sha256 manifest.json tenant-skills.txt
    sha256sum "$SNAP/state-classes.tar.gz" | cut -d' ' -f1 > "$SNAP/state-classes.sha256"
    upload_snapshot migrate "$SNAP/state-classes.tar.gz" "$SNAP/manifest.json" "$SNAP/manifest.sha256"
    # the local archive goes only once a copy exists in the store; otherwise it is the export
    if [ -f "$SNAP/uploaded-to" ]; then rm -f "$SNAP/state-classes.tar.gz"; else log "archive kept: $SNAP/state-classes.tar.gz"; fi
  fi
  if [ "$COPY_BACKUP" = 1 ]; then
    sb="$(source_object_url backups)/$SLUG"; tb="$(tenant_object_url "$SLUG" backups)/$SLUG"
    key=$(obj_src obj_ls "$sb" | grep -E '^state-[^/]*\.tar\.gz$' | sort | tail -1 || true)
    # FLEET_DIR still names the source fleet (no target yet, or the canary dry run): the copy would rewrite the
    # source's own objects and add .sha256 sidecars beside them. Nothing to copy.
    if [ "$sb" = "$tb" ]; then warn "target backups $tb is the source's own prefix (FLEET_DIR = the source fleet?); latest backup not copied"
    elif [ -z "$key" ]; then warn "no sidecar backup under $sb/"; else
      bk="$SNAP/source-backup"; mkdir -p "$bk"
      obj_src obj_cp "$sb/${key%.tar.gz}.manifest.json" "$bk/manifest.json"
      obj_src obj_cp "$sb/$key" "$bk/$key"
      [ "$(jq -r .sha256 "$bk/manifest.json")" = "$(sha256sum "$bk/$key" | cut -d' ' -f1)" ] || die "source backup $sb/$key does not match its manifest"
      obj_put "$bk/$key" "$tb/$key"; obj_put "$bk/manifest.json" "$tb/${key%.tar.gz}.manifest.json"
      rm -rf "$bk"; log "source backup $key copied to $tb/ (import-state.sh $SLUG --from-backup $tb/$key)"
    fi
  fi
  set_latest "$SNAP" state; log "done (axle source): $SNAP"; exit 0
fi
GW_POD=$(legacy_gateway_pod) || die "no running legacy gateway pod in $LEGACY_NS"
C="$LEGACY_GATEWAY_CONTAINER"; S="$LEGACY_STATE_DIR"
step "export state of '$SLUG' from $LEGACY_NS/$GW_POD -> $SNAP"

# tar_out <label> <local-file> <sh find/glob expression producing paths relative to the state dir>
# The pod-side script may only list and read (tar -c); legacy_exec's allowlist applies.
tar_out() {
  local label=$1 out=$2 lister=$3
  local script="cd $S && { $lister; } 2>/dev/null | sort -u | tar -cf - --ignore-failed-read --no-recursion -T - 2>/dev/null"
  if grep -qE '(^|[;&|[:space:]])(rm|mv|cp|chmod|chown|tee|truncate|mkdir|touch|ln|kill|>)' <<<"$lister"; then die "refusing lister with a mutating command"; fi
  legacy kubectl -n "$LEGACY_NS" exec "$GW_POD" -c "$C" -- sh -c "$script" > "$out" || true
  local n; n=$(tar -tf "$out" 2>/dev/null | grep -vc '/$' || true)
  log "$label: $n entries, $(human "$(stat -c %s "$out")")"
}
# Recursive variant (directories listed by the lister are archived whole).
tar_out_r() {
  local label=$1 out=$2 lister=$3 excludes=${4:-}
  local script="cd $S && { $lister; } 2>/dev/null | sort -u | tar -cf - --ignore-failed-read $excludes -T - 2>/dev/null"
  legacy kubectl -n "$LEGACY_NS" exec "$GW_POD" -c "$C" -- sh -c "$script" > "$out" || true
  local n; n=$(tar -tf "$out" 2>/dev/null | grep -vc '/$' || true)
  log "$label: $n entries, $(human "$(stat -c %s "$out")")"
}

# ---- tenant-authored skills list (same rule as inventory.sh) ----------------------------------
legacy_exec "$LEGACY_NS" "$GW_POD" "$C" "cd $S && python3 - <<'PY'
import json, os, glob
seeded=set()
try:
    for s in (json.load(open('skill-manifest.json')).get('skills') or []): seeded.add(s.get('name') if isinstance(s, dict) else s)
except Exception: pass
for d in sorted(glob.glob('workspace/skills/*/')):
    n=d.rstrip('/').split('/')[-1]
    if n not in seeded and not os.path.islink(d.rstrip('/')) and os.path.exists(os.path.join(d,'SKILL.md')): print(n)
PY" > "$SNAP/tenant-skills.txt" || true
log "tenant-authored skills: $(tr '\n' ' ' < "$SNAP/tenant-skills.txt")"

# ---- class 1 ---------------------------------------------------------------------------------
wantc 1 && tar_out "class1 (identity/config)" "$SNAP/class1.tar" \
  "ls openclaw.json agents.local.json5 accounts.local.json5 bindings.local.json5 mcp.local.json5; \
   find workspace -maxdepth 1 -type f -name '*.md' ! -name MEMORY.md; \
   find agents -mindepth 3 -maxdepth 3 -path 'agents/*/workspace/*.md' -type f ! -name MEMORY.md; \
   find agents -mindepth 3 -maxdepth 3 -path 'agents/*/agent/models.json' -type f"
# ---- class 2 ---------------------------------------------------------------------------------
wantc 2 && tar_out_r "class2 (memory)" "$SNAP/class2.tar" \
  "ls -d workspace/MEMORY.md workspace/memory mempalace/palace mempalace/config.yaml mempalace/exclude-agents.json mempalace/EXCLUDE_AGENTS.md mempalace/archive state/gmail-ingest; \
   find agents -mindepth 3 -maxdepth 3 \( -path 'agents/*/workspace/MEMORY.md' -o -path 'agents/*/workspace/memory' \)" \
  "--exclude='*.sqlite' --exclude='*.sqlite-wal' --exclude='*.sqlite-shm'"
# ---- class 3 ---------------------------------------------------------------------------------
if wantc 3; then if [ -s "$SNAP/tenant-skills.txt" ]; then
  tar_out_r "class3 (tenant skills)" "$SNAP/class3.tar" "$(sed 's#^#echo workspace/skills/#' "$SNAP/tenant-skills.txt" | tr '\n' ';' | sed 's/;$//')" "--exclude=node_modules"
else : > "$SNAP/class3.tar"; log "class3: no tenant-authored skills"; fi; fi
# ---- workspace extra --------------------------------------------------------------------------
if [ "$EXTRA" = 1 ] && wantc extra; then
  tar_out_r "workspace extra (documents, assets, scripts)" "$SNAP/workspace-extra.tar" \
    "ls -d workspace; find agents -mindepth 2 -maxdepth 2 -path 'agents/*/workspace' -type d" \
    "--exclude='*/memory' --exclude='*/MEMORY.md' --exclude='*/skills' --exclude='*/tmp' --exclude='node_modules' --exclude='.git' --exclude='*.sqlite*' --exclude='*/.cache' --exclude='*/plugins'"
fi
# ---- class 5 (residue) --------------------------------------------------------------------------
sess="find agents -mindepth 2 -maxdepth 2 -path 'agents/*/sessions' -type d; ls -d sessions;"
[ "$SKIP_SESSIONS" = 1 ] && sess=""
wantc 5 && tar_out_r "class5 (residue, pre-redaction)" "$SNAP/class5.tar" \
  "$sess ls -d workspace/tmp archive cron devices identity credentials logs exec-approvals.json"

# ---- extract, hash, manifest -------------------------------------------------------------------
step "extracting classes 1-3 (+extra) into tree/ and hashing"
for t in class1 class2 class3 workspace-extra; do [ -s "$SNAP/$t.tar" ] && tar -xf "$SNAP/$t.tar" -C "$SNAP/tree" 2>/dev/null || true; done
( cd "$SNAP/tree" && find . -type f -print0 | sort -z | xargs -0 sha256sum ) > "$SNAP/manifest.sha256"
python3 - "$SNAP" <<'PY'
import json, os, sys, tarfile, time
snap = sys.argv[1]
def members(t):
    p = os.path.join(snap, t)
    if not os.path.exists(p) or os.path.getsize(p) == 0: return [], 0
    with tarfile.open(p) as tf:
        ms = [m for m in tf.getmembers() if m.isfile()]
        return [m.name for m in ms], sum(m.size for m in ms)
out = {"snapshot": os.path.basename(snap), "generatedAt": time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), "classes": {}}
for t in ["class1", "class2", "class3", "workspace-extra", "class5"]:
    names, size = members(t + ".tar")
    out["classes"][t] = {"files": len(names), "bytes": size}
    if t != "workspace-extra" and t != "class5": out["classes"][t]["paths"] = names
tree_files = sum(1 for l in open(os.path.join(snap, "manifest.sha256")))
out["tree_files"] = tree_files
skills = [l.strip() for l in open(os.path.join(snap, "tenant-skills.txt")) if l.strip()]
out["tenant_skills"] = skills
prev = os.path.join(snap, "manifest.json")
if os.path.exists(prev):  # --into: keep the classes that were not rebuilt this run
    old = json.load(open(prev)).get("classes", {})
    for k, v in old.items():
        if k not in out["classes"] or out["classes"][k]["files"] == 0 and not os.path.exists(os.path.join(snap, k + ".tar")):
            out["classes"][k] = v
json.dump(out, open(os.path.join(snap, "manifest.json"), "w"), indent=1)
print(json.dumps({k: {"files": v["files"], "bytes": v["bytes"]} for k, v in out["classes"].items()}))
PY
# The extracted tree plus the manifest are the artefact; the class archives are redundant on disk.
rm -f "$SNAP"/class1.tar "$SNAP"/class2.tar "$SNAP"/class3.tar "$SNAP"/workspace-extra.tar
log "manifest: $(tail -1 "$LOG_FILE" >/dev/null; cat "$SNAP/manifest.json" | jq -c '.classes | map_values({files,bytes})')"

# ---- class 5: redact and archive ------------------------------------------------------------------
if [ -s "$SNAP/class5.tar" ]; then
  step "redacting class 5 residue"
  tar -xf "$SNAP/class5.tar" -C "$SNAP/residue" 2>/dev/null || true
  python3 "$LIB_DIR/redact.py" --tree "$SNAP/residue" | tee "$SNAP/class5-redaction.json" | redact >&2
  tar -czf "$SNAP/class5-redacted.tar.gz" -C "$SNAP/residue" .
  rm -rf "$SNAP/residue" "$SNAP/class5.tar"
  sha256sum "$SNAP/class5-redacted.tar.gz" | cut -d' ' -f1 > "$SNAP/class5-redacted.sha256"
  log "class5 archive: $(human "$(stat -c %s "$SNAP/class5-redacted.tar.gz")") sha256 $(cat "$SNAP/class5-redacted.sha256")"
fi
# Classes 1-3 + extra as one archive for safekeeping in the tenant backup bucket (built only when uploading).
if [ "$UPLOAD" = 1 ]; then
  tar -czf "$SNAP/state-classes.tar.gz" -C "$SNAP" tree manifest.sha256 manifest.json tenant-skills.txt
  upload_snapshot legacy "$SNAP/state-classes.tar.gz" "$SNAP/manifest.json" "$SNAP/manifest.sha256" "$SNAP/class5-redacted.tar.gz" "$SNAP/class5-redacted.sha256"
  rm -f "$SNAP/state-classes.tar.gz"
fi
set_latest "$SNAP" state
log "done: $SNAP (state/latest)"
