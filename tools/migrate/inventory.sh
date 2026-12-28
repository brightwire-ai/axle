#!/usr/bin/env bash
# inventory.sh <slug> [--out <markdown-path>] [--data-counts] [--no-keycloak]
#
# READ-ONLY inventory of one legacy spoke: gateway image and OpenClaw version, personas, channels,
# MCP servers (names only), tenant skills with a first-pass keep/drop, memory footprint, running
# modules and their data (databases, PVCs, buckets), Keycloak realm clients, Pulse dashboards,
# Secret Manager names (names only), public hostnames.
#
# Everything the tool touches on the legacy side is a read: kubectl get/exec with cat/ls/find/du,
# a read-only sqlite open, gcloud list/describe, gcloud storage ls/du, kcadm get. Overlay files are
# copied into ${MIGRATE_HOME}/<slug>/inventory/<ts>/overlay (0600) so they can be parsed locally;
# only redacted copies are ever rendered.
#
#   --data-counts   also count Planka/Twenty/Mattermost/Akaunting records through the legacy public
#                   APIs using the tenant's legacy integration secrets (values read into shell
#                   variables only). Operator-run: reads customer integrations; off by default.
#   --no-keycloak   skip the kcadm realm read (it logs into the legacy Keycloak admin API).
set -euo pipefail
. "$(dirname "$0")/lib/common.sh"
require_slug "${1:-}"; shift || true
OUT_MD=""; DATA_COUNTS=0; KEYCLOAK=1
while [ $# -gt 0 ]; do case "$1" in
  --out) OUT_MD="$2"; shift 2 ;;
  --data-counts) DATA_COUNTS=1; shift ;;
  --no-keycloak) KEYCLOAK=0; shift ;;
  *) die "unknown flag $1" ;;
esac; done
need kubectl gcloud jq python3 node

INV="$WORK/inventory/$TS"; mkdir -p "$INV/overlay" "$INV/k8s"
step "inventory of legacy spoke '$SLUG' (namespace $LEGACY_NS) -> $INV"

# ---- 1. gateway -------------------------------------------------------------------------------
GW_POD=$(legacy_gateway_pod) || die "no running gateway pod in $LEGACY_NS (selector $LEGACY_GATEWAY_SELECTOR)"
legacy_kubectl -n "$LEGACY_NS" get deploy -o json > "$INV/k8s/deployments.json"
legacy_kubectl -n "$LEGACY_NS" get pvc -o json > "$INV/k8s/pvcs.json"
legacy_kubectl -n "$LEGACY_NS" get ingress -o json > "$INV/k8s/ingress.json"
legacy_kubectl -n "$LEGACY_NS" get cronjob -o json > "$INV/k8s/cronjobs.json"
legacy_kubectl -n "$LEGACY_NS" get externalsecret -o json > "$INV/k8s/externalsecrets.json" 2>/dev/null || echo '{"items":[]}' > "$INV/k8s/externalsecrets.json"
legacy_kubectl -n "$LEGACY_NS" get httproute -o json > "$INV/k8s/httproutes.json" 2>/dev/null || echo '{"items":[]}' > "$INV/k8s/httproutes.json"
legacy_kubectl -n "$LEGACY_NS" get pod "$GW_POD" -o json > "$INV/k8s/gateway-pod.json"
# Secret *names* referenced by the gateway pod (envFrom/volumes), never values.
jq -r '[.spec.containers[].envFrom[]?.secretRef.name, .spec.volumes[]?.secret?.secretName] | map(select(.)) | unique | .[]' "$INV/k8s/gateway-pod.json" > "$INV/k8s/gateway-secret-refs.txt" || true

GW_IMAGE=$(jq -r '.spec.containers[] | select(.name=="'"$LEGACY_GATEWAY_CONTAINER"'") | .image' "$INV/k8s/gateway-pod.json")
GW_VERSION=$(legacy_exec "$LEGACY_NS" "$GW_POD" "$LEGACY_GATEWAY_CONTAINER" 'openclaw --version 2>/dev/null || echo unknown' | tail -1)
log "gateway pod $GW_POD image $GW_IMAGE version $GW_VERSION"

# ---- 2. overlays and base config (local 0600 copies, parsed locally) ----------------------------
for f in openclaw.json agents.local.json5 accounts.local.json5 bindings.local.json5 mcp.local.json5; do
  if legacy_exec "$LEGACY_NS" "$GW_POD" "$LEGACY_GATEWAY_CONTAINER" "cat $LEGACY_STATE_DIR/$f" > "$INV/overlay/$f" 2>/dev/null; then
    json5_to_json "$INV/overlay/$f" > "$INV/overlay/$f.json" 2>/dev/null || warn "could not parse $f as JSON5"
    json5_redacted "$INV/overlay/$f" > "$INV/overlay/$f.redacted.json" 2>/dev/null || true
  else
    warn "$f not present in the legacy state dir"; rm -f "$INV/overlay/$f"
  fi
done

# ---- 3. filesystem facts from the gateway pod (read-only) --------------------------------------
# One exec that prints a JSON document; python inside the pod keeps the parsing robust.
legacy_exec "$LEGACY_NS" "$GW_POD" "$LEGACY_GATEWAY_CONTAINER" "cd $LEGACY_STATE_DIR && python3 - <<'PY'
import json, os, sqlite3, glob
root = os.getcwd()
def lines(p):
    try: return sum(1 for _ in open(p, 'rb'))
    except Exception: return 0
def du(p):
    t = 0
    for r, _d, fs in os.walk(p):
        for f in fs:
            try: t += os.lstat(os.path.join(r, f)).st_size
            except Exception: pass
    return t
def mem(ws):
    m = os.path.join(ws, 'memory')
    files = [f for f in glob.glob(os.path.join(m, '*.md'))] if os.path.isdir(m) else []
    return {'memory_md_lines': lines(os.path.join(ws, 'MEMORY.md')), 'memory_md_present': os.path.exists(os.path.join(ws, 'MEMORY.md')),
            'memory_files': len(files), 'memory_bytes': sum(os.path.getsize(f) for f in files),
            'top_md': sorted(os.path.basename(f) for f in glob.glob(os.path.join(ws, '*.md'))),
            'workspace_bytes': du(ws), 'workspace_files': sum(len(fs) for _r, _d, fs in os.walk(ws))}
out = {'state_dir': root, 'personas': {}}
out['personas']['main'] = dict(mem('workspace'), workspace='workspace')
for a in sorted(glob.glob('agents/*/')):
    aid = a.rstrip('/').split('/')[-1]
    ws = os.path.join(a, 'workspace'); ag = os.path.join(a, 'agent')
    e = {'has_workspace': os.path.isdir(ws), 'has_agent_dir': os.path.isdir(ag),
         'models_json': os.path.exists(os.path.join(ag, 'models.json')), 'sessions_bytes': du(os.path.join(a, 'sessions'))}
    if os.path.isdir(ws): e.update(mem(ws)); e['workspace'] = ws
    if aid == 'main' and not os.path.isdir(ws):
        out['personas']['main'].update({k: v for k, v in e.items() if k not in ('has_workspace',)}); continue
    out['personas'][aid] = e
mp = 'mempalace'
out['mempalace'] = {'present': os.path.isdir(mp), 'palace_bytes': du(os.path.join(mp, 'palace')) if os.path.isdir(mp) else 0,
                    'files': sorted(os.listdir(mp)) if os.path.isdir(mp) else [], 'venv': os.path.isdir('.mempalace-venv')}
gi = 'state/gmail-ingest'
out['gmail_ingest'] = {'present': os.path.isdir(gi), 'files': sorted(os.listdir(gi)) if os.path.isdir(gi) else [], 'bytes': du(gi) if os.path.isdir(gi) else 0}
out['memory_indexes'] = {os.path.basename(f): os.path.getsize(f) for f in glob.glob('memory/*.sqlite')}
out['class4'] = {k: du(k) for k in ['.mempalace-venv', 'codex-home', 'browser', 'npm', 'memory', '.cache', 'state/litellm-end-user'] if os.path.exists(k)}
out['class5'] = {k: du(k) for k in ['sessions', 'workspace/tmp', 'archive', 'cron', 'devices', 'identity', 'credentials', 'logs', 'media'] if os.path.exists(k)}
out['class5']['sessions_total'] = sum(du(os.path.join(a, 'sessions')) for a in glob.glob('agents/*/'))
out['total_bytes'] = du('.')
# tenant skills vs seeded copies (skill-manifest.json is written by the seed init container)
seeded = set()
try:
    m = json.load(open('skill-manifest.json'))
    for s in (m.get('skills') or []): seeded.add(s.get('name') or s.get('id') or s if isinstance(s, str) else s.get('name'))
except Exception: pass
skills = []
for d in sorted(glob.glob('workspace/skills/*/')):
    n = d.rstrip('/').split('/')[-1]
    skills.append({'name': n, 'seeded': n in seeded, 'symlink': os.path.islink(d.rstrip('/')), 'bytes': du(d), 'has_skill_md': os.path.exists(os.path.join(d, 'SKILL.md'))})
out['skills'] = skills
out['seeded_manifest_count'] = len(seeded)
# cron jobs: OpenClaw 2026.x keeps them in state/openclaw.sqlite (read-only open)
try:
    c = sqlite3.connect('file:state/openclaw.sqlite?mode=ro', uri=True)
    out['cron_jobs'] = c.execute('select count(*) from cron_jobs').fetchone()[0]
    try: out['cron_jobs_enabled'] = c.execute('select count(*) from cron_jobs where enabled=1').fetchone()[0]
    except Exception: out['cron_jobs_enabled'] = None
    c.close()
except Exception as e:
    out['cron_jobs'] = None; out['cron_error'] = str(e)[:120]
print(json.dumps(out))
PY" > "$INV/fs.json" || die "filesystem probe failed"
log "filesystem probe: $(jq -c '{personas: (.personas|length), skills: (.skills|length), mempalace: .mempalace.present, cron_jobs}' "$INV/fs.json")"

# ---- 4. Cloud SQL databases (names only; sizes are not readable without a query) -----------------
{
  [ -n "$LEGACY_PG_INSTANCE" ] && legacy gcloud sql databases list --instance "$LEGACY_PG_INSTANCE" --format='value(name)' 2>/dev/null | sed "s/^/$LEGACY_PG_INSTANCE postgres /"
  for i in $LEGACY_MYSQL_INSTANCES; do legacy gcloud sql databases list --instance "$i" --format='value(name)' 2>/dev/null | sed "s/^/$i mysql /"; done
} | awk -v s="$SLUG" -v u="$SLUG_US" '$3 ~ ("(^|_)" s "($|_)") || $3 ~ ("(^|_)" u "($|_)") || $3 ~ ("^" s "-") {print}' > "$INV/databases.txt" || true
[ -f "$WORK/extra-databases.txt" ] && grep -v '^#' "$WORK/extra-databases.txt" >> "$INV/databases.txt" || true
log "databases matching the slug: $(wc -l < "$INV/databases.txt")"

# ---- 5. buckets --------------------------------------------------------------------------------
# Tenant buckets by purpose (prefix + slug + purpose), plus the legacy CMS asset bucket shapes.
legacy gcloud storage ls 2>/dev/null | grep -E "^gs://(${LEGACY_BUCKET_PREFIX}${SLUG}-(docs|datasets|dashboards|filemanager|documenso|ghost-assets|assets|backups)|${SLUG}-ghost-assets|${SLUG}-assets)/$" > "$INV/buckets.txt" || true
# Operator-local additions (databases or buckets whose names do not carry the slug), one per line:
#   ${MIGRATE_HOME}/<slug>/extra-buckets.txt   gs://... ;   ${MIGRATE_HOME}/<slug>/extra-databases.txt   <instance> <engine> <db>
[ -f "$WORK/extra-buckets.txt" ] && grep -v '^#' "$WORK/extra-buckets.txt" >> "$INV/buckets.txt" || true
: > "$INV/buckets.tsv"
while read -r b; do
  [ -n "$b" ] || continue
  bytes=$(legacy gcloud storage du -s "$b" 2>/dev/null | awk '{print $1}'); bytes=${bytes:-0}
  objs=$(legacy gcloud storage ls -r "${b}**" 2>/dev/null | grep -vE ':$|/$' | grep -c . || true)
  extra=""
  case "$b" in *-dashboards/) extra=$(legacy gcloud storage ls -r "${b}dashboards/**" 2>/dev/null | grep -c '\.json$' || true) ;; esac
  printf '%s\t%s\t%s\t%s\n' "$b" "$bytes" "$objs" "$extra" >> "$INV/buckets.tsv"
done < "$INV/buckets.txt"
log "buckets: $(wc -l < "$INV/buckets.tsv")"

# ---- 6. Secret Manager names (names only) ----------------------------------------------------------
legacy gcloud secrets list --format='value(name)' 2>/dev/null | sed 's#.*/##' \
  | grep -E "^(tenant|platform)--${SLUG}--" > "$INV/secret-names.txt" || true
log "secret names: $(wc -l < "$INV/secret-names.txt") (tenant--: $(grep -c "^tenant--${SLUG}--" "$INV/secret-names.txt" || true), int: $(grep -c "^tenant--${SLUG}--int--" "$INV/secret-names.txt" || true), platform--: $(grep -c "^platform--${SLUG}--" "$INV/secret-names.txt" || true))"

# ---- 7. Keycloak realm (kcadm read with the pod's own admin env; nothing printed) -----------------
: > "$INV/keycloak.txt"
if [ "$KEYCLOAK" = 1 ]; then
  KC_POD=$(legacy_kubectl -n "$LEGACY_KEYCLOAK_NS" get pod -l "$LEGACY_KEYCLOAK_SELECTOR" --field-selector=status.phase=Running -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
  if [ -n "$KC_POD" ]; then
    REALM="${LEGACY_REALM_PREFIX}${SLUG}"
    # The kcadm config lives in the pod's /tmp for the duration of the read and is removed after.
    # shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
    legacy kubectl -n "$LEGACY_KEYCLOAK_NS" exec "$KC_POD" -- sh -c '
      # axle-migrate:allow-redirect (kcadm needs a config file; it is created and removed in /tmp)
      CFG=/tmp/kcadm-inv-$$.config; K=/opt/keycloak/bin/kcadm.sh
      $K config credentials --server http://localhost:8080 --realm master --user "$KEYCLOAK_ADMIN" --password "$KEYCLOAK_ADMIN_PASSWORD" --config $CFG >/dev/null 2>&1 || { echo LOGIN_FAILED; exit 0; }
      R='"$REALM"'
      $K get realms/$R --config $CFG --fields realm,enabled,displayName 2>/dev/null | grep -o "\"[a-zA-Z]*\" : [^,}]*" | tr -d "\"" | sed "s/^/realm /"
      echo -n "clients "; $K get clients -r $R --config $CFG --fields clientId 2>/dev/null | grep -o "\"clientId\" : \"[^\"]*\"" | cut -d\" -f4 | grep -vE "^(account|account-console|admin-cli|broker|realm-management|security-admin-console)$" | tr "\n" " "; echo
      echo -n "users "; $K get users -r $R --config $CFG --fields id 2>/dev/null | grep -c "\"id\""
      echo -n "groups "; $K get groups -r $R --config $CFG --fields name 2>/dev/null | grep -o "\"name\" : \"[^\"]*\"" | cut -d\" -f4 | tr "\n" " "; echo
      echo -n "idps "; $K get identity-provider/instances -r $R --config $CFG --fields alias 2>/dev/null | grep -o "\"alias\" : \"[^\"]*\"" | cut -d\" -f4 | tr "\n" " "; echo
      rm -f $CFG' > "$INV/keycloak.txt" 2>/dev/null || warn "keycloak read failed"
    log "keycloak: $(grep -E '^clients' "$INV/keycloak.txt" || echo 'no data')"
  else warn "no Keycloak pod found; skipping realm read"; fi
fi

# ---- 8. hostnames (Ingress + HTTPRoute + hub Caddy if readable) ------------------------------------
{
  jq -r '.items[] | .spec.rules[]? | .host as $h | .http.paths[]? | "\($h)\t\(.path // "/")\t\(.backend.service.name):\(.backend.service.port.number // .backend.service.port.name)"' "$INV/k8s/ingress.json"
  jq -r '.items[] | .spec.hostnames[]? as $h | "\($h)\t/\thttproute:\(.metadata.name)"' "$INV/k8s/httproutes.json"
  # Hub-VM Caddy site blocks that belong to this tenant (<slug>-<svc>.<domain>, <slug>.<tld>, www.<slug>.<tld>).
  if [ -r /etc/caddy/Caddyfile ]; then grep -oE "^(www\.)?${SLUG}[.-][a-z0-9.-]*\.[a-z]+" /etc/caddy/Caddyfile | sed 's/$/\t\/\tcaddy(hub VM)/' || true; fi
} | sort -u > "$INV/hostnames.tsv"
log "hostnames: $(wc -l < "$INV/hostnames.tsv")"

# ---- 9. optional data-level counts through the legacy public APIs (operator-run) ------------------
: > "$INV/data-counts.json"
if [ "$DATA_COUNTS" = 1 ]; then
  step "data-level counts through legacy APIs (secrets read into variables only)"
  bash "$LIB_DIR/data-counts.sh" legacy "$SLUG" "$INV/hostnames.tsv" > "$INV/data-counts.json" || warn "data counts incomplete"
fi

# ---- 10. render -----------------------------------------------------------------------------------
python3 "$LIB_DIR/render-inventory.py" "$INV" "$SLUG" "$GW_IMAGE" "$GW_VERSION" "$GW_POD" "${AXLE_DIR:-}" > "$INV/inventory.json"
python3 "$LIB_DIR/render-inventory.py" --markdown "$INV/inventory.json" | redact > "$WORK/inventory-$SLUG.md"
set_latest "$INV" inventory
log "wrote $WORK/inventory-$SLUG.md and $INV/inventory.json"
if [ -n "$OUT_MD" ]; then mkdir -p "$(dirname "$OUT_MD")"; cp "$WORK/inventory-$SLUG.md" "$OUT_MD"; log "copied to $OUT_MD"; fi
# Summary line for the fleet-wide table.
jq -r '"\(.slug) | personas=\(.personas|length) | memoryMB=\(.memory.total_class2_mb) | modules_running=\(.modules.running|length) | dbs=\(.databases|length) | buckets=\(.buckets|length) | integrations=\(.secrets.int_count)"' "$INV/inventory.json" | tee -a "$LOG_FILE"
