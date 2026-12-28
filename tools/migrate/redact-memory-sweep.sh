#!/usr/bin/env bash
# redact-memory-sweep.sh <slug|hub> [--apply] [--no-reindex] [--compare-secrets] [--refresh-sm-hashes] [--keep-tmp]
#
# Credential sweep of the persona workspaces on an Axle tenant's gateway state volume (hub or spoke):
# the memory notes a tenant carried from the legacy platform (`legacy/**`, `legacy-hub/**`, `legacy-*/**`),
# every markdown file under `workspace/` (MEMORY.md, memory/*.md, docs, personas/*) -- binaries, sqlite
# and anything larger than 8 MB are skipped. Runs at every import and at cutover (docs/runbooks/agent-memory.md
# "Redaction sweep"); idempotent.
#
#   report (default)  streams the files out of the gateway container (`kubectl exec -i ... tar`, Python
#                     selection) into a local 0700 temp dir, runs gitleaks (repo CI container, rules
#                     lib/gitleaks-sweep.toml) and the class-5 regex set (lib/redact.py), prints a report
#                     by rule and by file: rule, file, line, first 4 characters. Values never appear.
#   --apply           rewrites the matches in place as `[redacted:<rule>]` through the same pipe (tar of the
#                     changed files, imported by python3 in the gateway container as uid 1000; a file that
#                     changed since the export is skipped, not overwritten), appends file/line/rule to
#                     `<state>/workspace/.redaction-log`, then re-runs the memorySearch index
#                     (`openclaw memory index --force --agent <id>` for every configured agent).
#   --compare-secrets sha256 of every matched value is compared with the sha256 of every current Axle
#                     Secret Manager value (names only are printed: a match means the redacted string is a
#                     live secret and must be rotated). Hash table cached in $MIGRATE_HOME/.sm-hashes-axle
#                     (0600, --refresh-sm-hashes rebuilds it; delete it when the sweep campaign is over).
#
# Local artefacts: $MIGRATE_HOME/<slug>/sweep/sweep-<ts>.txt (report, no values), sweep-<ts>.log.tsv
# (what --apply rewrote: file, line, rule). The temp dir with the exported files is shredded on exit.
set -euo pipefail
. "$(dirname "$0")/lib/common.sh"
require_slug "${1:-}"; shift || true
[ "$SLUG" = hub ] && AXLE_NS=hub   # the hub gateway lives in namespace `hub`, not spoke-hub
APPLY=0; REINDEX=1; COMPARE=0; REFRESH=0; KEEP=0
STATE_HOME=/home/node/.openclaw
GITLEAKS_IMAGE="${GITLEAKS_IMAGE:-ghcr.io/gitleaks/gitleaks:v8.24.3}"
SM_HASH_CACHE="${SM_HASH_CACHE:-$MIGRATE_HOME/.sm-hashes-axle}"
while [ $# -gt 0 ]; do case "$1" in
  --apply) APPLY=1; shift ;;
  --no-reindex) REINDEX=0; shift ;;
  --compare-secrets) COMPARE=1; shift ;;
  --refresh-sm-hashes) REFRESH=1; COMPARE=1; shift ;;
  --keep-tmp) KEEP=1; shift ;;
  *) die "unknown flag $1" ;;
esac; done
need kubectl python3 jq tar shred
if command -v gitleaks >/dev/null; then GL=cli; elif command -v docker >/dev/null; then GL=docker; else die "need gitleaks or docker (CI image $GITLEAKS_IMAGE)"; fi

POD=$(axle_gateway_pod) || die "no running gateway pod in $AXLE_NS"
mkdir -p "$WORK/sweep"; REPORT="$WORK/sweep/sweep-$TS.txt"; LOGTSV="$WORK/sweep/sweep-$TS.log.tsv"
TMP=$(mktemp -d "${TMPDIR:-/tmp}/redact-sweep-$SLUG-XXXXXX"); chmod 700 "$TMP"
cleanup() {
  if [ "$KEEP" = 1 ]; then warn "keeping $TMP (--keep-tmp): shred it yourself"; return; fi
  find "$TMP" -type f -exec shred -u -z -n 1 {} + 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT
step "redaction sweep of '$SLUG' ($AXLE_NS/$POD, apply=$APPLY, gitleaks=$GL) -> $REPORT"

# ---- 1. export: select text files in the gateway container, stream a tar ------------------------------------
read -r -d '' PY_EXPORT <<'PY' || true
import os, sys, tarfile
state = sys.argv[1]
ws = os.path.join(state, "workspace")
TEXT_EXT = {'.md', '.txt', '.json', '.json5', '.jsonl', '.yaml', '.yml', '.log', '.sh', '.py', '.js', '.mjs', '.ts',
            '.html', '.csv', '.toml', '.ini', '.env', '.cfg', '.conf', '.mmd', '.service', '.tsv', '.xml', ''}
SKIP_DIRS = {'node_modules', '.git', '__pycache__', '.cache', '.venv', 'tmp'}
def legacy_path(rel):
    return any(p == 'legacy' or p.startswith('legacy-') for p in rel.split(os.sep)[:-1])
def is_text(p):
    if os.path.splitext(p)[1].lower() not in TEXT_EXT or '.sqlite' in p:
        return False
    try:
        with open(p, 'rb') as f:
            return b'\0' not in f.read(4096)
    except OSError:
        return False
n = 0
with tarfile.open(fileobj=sys.stdout.buffer, mode='w|') as tf:
    for root, dirs, names in os.walk(ws):
        dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS)
        for name in sorted(names):
            p = os.path.join(root, name)
            rel = os.path.relpath(p, state)
            if os.path.islink(p) or not os.path.isfile(p):
                continue
            if not (name.endswith('.md') or legacy_path(rel)):
                continue
            if os.path.getsize(p) > 8 * 1024 * 1024 or not is_text(p):
                continue
            tf.add(p, arcname=rel, recursive=False); n += 1
sys.stderr.write(f"exported {n} files\n")
PY
axle_kubectl -n "$AXLE_NS" get pod "$POD" -o name >/dev/null   # refreshes a stale GKE auth plugin cache first
mkdir -p "$TMP/tree"
printf '%s' "$PY_EXPORT" | axle kubectl -n "$AXLE_NS" exec -i "$POD" -c gateway -- python3 - "$STATE_HOME" > "$TMP/tree.tar" 2> "$TMP/export.err" \
  || die "export failed: $(grep -v '^\[' "$TMP/export.err" | tail -2)"
tar -xf "$TMP/tree.tar" -C "$TMP/tree"
NFILES=$(find "$TMP/tree" -type f | wc -l)
log "exported $NFILES text files ($(human "$(stat -c %s "$TMP/tree.tar")")) from $STATE_HOME/workspace"

# ---- 2. scan: gitleaks + class-5 regex set ---------------------------------------------------------------
GLCFG="$LIB_DIR/gitleaks-sweep.toml"
if [ "$GL" = cli ]; then
  gitleaks detect --source "$TMP/tree" --no-git --config "$GLCFG" --report-format json --report-path "$TMP/gitleaks.json" --exit-code 0 >"$TMP/gitleaks.err" 2>&1 || true
else
  # --user: the report (it holds the matched values until shredded) must be owned by the operator, not root
  docker run --rm --user "$(id -u):$(id -g)" -v "$TMP/tree:/scan:ro" -v "$GLCFG:/cfg.toml:ro" -v "$TMP:/out" "$GITLEAKS_IMAGE" \
    detect --source /scan --no-git --config /cfg.toml --report-format json --report-path /out/gitleaks.json --exit-code 0 >"$TMP/gitleaks.err" 2>&1 || true
fi
[ -s "$TMP/gitleaks.json" ] || echo '[]' > "$TMP/gitleaks.json"
chmod 600 "$TMP/gitleaks.json" 2>/dev/null || true
log "gitleaks: $(grep -o 'leaks found: [0-9]*\|no leaks found' "$TMP/gitleaks.err" | tail -1)"
SUMMARY=$(python3 "$LIB_DIR/sweep.py" scan --tree "$TMP/tree" --gitleaks "$TMP/gitleaks.json" --matches "$TMP/matches.json" \
            --report "$REPORT" --value-hashes "$TMP/value-hashes.txt")
log "scan: $SUMMARY"
{ echo "# redaction sweep $SLUG $TS ($AXLE_NS/$POD) mode=$([ "$APPLY" = 1 ] && echo apply || echo report)"; cat "$REPORT"; } > "$REPORT.tmp" && mv "$REPORT.tmp" "$REPORT"
sed -n '1,/^matches (rule/p' "$REPORT" | while IFS= read -r l; do log "$l"; done
MATCHES=$(jq -r '.matches' <<<"$SUMMARY")

# ---- 3. compare with Secret Manager (hashes only) -------------------------------------------------------
if [ "$COMPARE" = 1 ] && [ "$MATCHES" != 0 ]; then
  need gcloud sha256sum
  if [ "$REFRESH" = 1 ] || [ ! -s "$SM_HASH_CACHE" ]; then
    step "hashing current Axle Secret Manager values into $SM_HASH_CACHE (names and sha256 only)"
    : > "$SM_HASH_CACHE.tmp"; chmod 600 "$SM_HASH_CACHE.tmp"
    while IFS= read -r name; do
      [ -n "$name" ] || continue
      v=$(axle gcloud secrets versions access latest --secret "$name" 2>/dev/null | tr -d '\0') || { warn "cannot read $name (no version or no access); skipped"; continue; }
      h=$(printf '%s' "$v" | sha256sum | cut -d' ' -f1); unset v
      printf '%s\t%s\n' "$h" "$name" >> "$SM_HASH_CACHE.tmp"
    done < <(axle gcloud secrets list --format='value(name)')
    mv "$SM_HASH_CACHE.tmp" "$SM_HASH_CACHE"
    log "hashed $(wc -l < "$SM_HASH_CACHE") secrets"
  fi
  ROT=$(join -t $'\t' <(sort "$TMP/value-hashes.txt") <(sort "$SM_HASH_CACHE") | cut -f2- | awk -F'\t' '{print "ROTATE: " $2 " -- found in " $1}')
  { echo; echo "secret manager comparison (sha256 of matched value == sha256 of a current Axle secret):"; [ -n "$ROT" ] && echo "$ROT" || echo "  none"; } >> "$REPORT"
  if [ -n "$ROT" ]; then while IFS= read -r l; do warn "$l"; done <<<"$ROT"; else log "secret manager comparison: no matched value equals a current Axle secret"; fi
fi

# ---- 4. apply: rewrite locally, push the changed files back, log, reindex -------------------------------
if [ "$APPLY" = 1 ] && [ "$MATCHES" != 0 ]; then
  step "rewriting $MATCHES matches as [redacted:<rule>] and pushing the changed files into $AXLE_NS/$POD"
  RW=$(python3 "$LIB_DIR/sweep.py" rewrite --tree "$TMP/tree" --matches "$TMP/matches.json" --out-tar "$TMP/changed.tar" --log-tsv "$LOGTSV")
  log "rewrite: $RW"
  read -r -d '' PY_IMPORT <<'PY' || true
import hashlib, json, os, sys, tarfile, time
state = sys.argv[1]
res = {"written": [], "skipped_changed": [], "missing": [], "log_lines": 0}
with tarfile.open(fileobj=sys.stdin.buffer, mode='r|') as tf:
    manifest = None
    for m in tf:
        data = tf.extractfile(m).read()
        if m.name == '.sweep-manifest.json':
            manifest = json.loads(data); continue
        if manifest is None or m.name not in manifest['files'] or '..' in m.name.split('/'):
            continue
        p = os.path.join(state, m.name)
        if not os.path.isfile(p):
            res["missing"].append(m.name); continue
        cur = open(p, 'rb').read()
        if hashlib.sha256(cur.decode('utf-8', 'surrogateescape').encode('utf-8', 'surrogateescape')).hexdigest() != manifest['files'][m.name]['sha256']:
            res["skipped_changed"].append(m.name); continue
        tmp = p + '.sweep-tmp'
        with open(tmp, 'wb') as f:
            f.write(data)
        os.chmod(tmp, manifest['files'][m.name]['mode'] or 0o640)
        os.replace(tmp, p)
        res["written"].append(m.name)
if manifest:
    written = set(res["written"])
    lp = os.path.join(state, 'workspace', '.redaction-log')
    with open(lp, 'a', encoding='utf-8') as lg:
        for e in manifest['log']:
            if e['file'] in written:
                lg.write(f"{manifest['generatedAt']}\t{e['file']}\t{e['line']}\t{e['rule']}\n"); res["log_lines"] += 1
    os.chmod(lp, 0o640)
print(json.dumps({"written": len(res["written"]), "skipped_changed": res["skipped_changed"], "missing": res["missing"], "log_lines": res["log_lines"]}))
PY
  IMP=$(axle kubectl -n "$AXLE_NS" exec -i "$POD" -c gateway -- python3 -c "$PY_IMPORT" "$STATE_HOME" < "$TMP/changed.tar" 2>"$TMP/import.err" | grep '^{' | tail -1) \
    || die "import failed: $(grep -v '^\[' "$TMP/import.err" | tail -2)"
  log "import: $IMP"
  { echo; echo "apply: $IMP"; echo "redaction log: $STATE_HOME/workspace/.redaction-log (file, line, rule) and $LOGTSV"; } >> "$REPORT"
  if [ "$REINDEX" = 1 ]; then
    step "memorySearch re-index"
    for a in $(axle kubectl -n "$AXLE_NS" exec "$POD" -c gateway -- openclaw agents list --json 2>/dev/null | grep -v '^\[[a-zA-Z]' | jq -r '.[].id // empty' 2>/dev/null); do
      r=$(axle kubectl -n "$AXLE_NS" exec "$POD" -c gateway -- openclaw memory index --force --agent "$a" 2>&1 | grep -v '^\[[a-zA-Z]\|^Require stack\|^- /' | grep . | tail -1 || true)
      log "reindex $a: ${r:-ok}"
    done
  fi
elif [ "$APPLY" = 1 ]; then
  log "nothing to redact"
fi
log "report: $REPORT"
