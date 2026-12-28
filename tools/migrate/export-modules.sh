#!/usr/bin/env bash
# export-modules.sh <slug> [--execute] [--only <planka,twenty,mattermost,rag,akaunting,documenso,filemanager>]
#                          [--pvc] [--realm] [--buckets] [--no-upload] [--source legacy|axle] [--to <url-prefix>]
#                          [--provider gcp|azure] [--domain-map <old>=<new>] [--from-exports <gs://<bucket>/sql-exports/<TS>>]
#
# Module data out of the LEGACY project (or, with --source axle, out of a SOURCE Axle spoke: plan unit A12), by
# data contract, without writing to the source side:
#
#   databases   pg_dump --no-owner --no-privileges --format=plain | gzip, streamed over kubectl exec
#               from a legacy pod that carries both the client binary and the module's DATABASE_URL
#               (probed; the tools never inject credentials). Output matches what the Axle module
#               restore hook replays (restore.fromObject). MySQL (books, CMS) uses mysqldump the same
#               way when a pod has it.
#   --pvc       tar stream of each module PVC mount (planka avatars/attachments, twenty local
#               storage, mattermost data, akaunting data) from the pod that mounts it.
#   --realm     Keycloak realm read: realm representation, clients, groups, roles, users (no
#               credentials are exported by the admin API; users get new passwords on Axle).
#   --buckets   rsync of the tenant buckets (docs, datasets, dashboards, filemanager, documenso) to a local
#               staging dir with the source identity, then to the target tenant buckets or Blob containers
#               (lib/objects.sh: gcloud storage rsync, or azcopy sync --put-md5), then a name + MD5 comparison of
#               the staging tree and the target written to <out>/buckets/<purpose>/verify.json (no identity
#               holds both sides).
#
# --source axle (cross-cloud move of an Axle spoke; SOURCE_KUBECONFIG, SOURCE_CLOUDSDK_CONFIG, SOURCE_FLEET_DIR):
#   the module list is the SOURCE fleet's spokes/<slug>/modules.yaml (enabled entries; no gcloud sql), database
#   names follow the Axle data contract (<module>_<slug>, openwebui_<slug>, <slug>_rag, akaunting_<slug>, or the
#   entry's database.name); dumps run over kubectl exec in a source module pod that has the client and the
#   connection env (as for legacy), else the newest module backup object <backups>/<slug>/modules/<module>/
#   pre-upgrade-*.sql.gz (the module's own PreSync pg_dump) is fetched. The cutover-day delta is
#   final-delta-export.sh (source project owner); --from-exports <its sql-exports/<TS> prefix> then takes every
#   module's <prefix>/<slug>/{pg,mysql}/<database>.sql.gz instead of the exec or backup route. Buckets come from the source fleet values (sidecar.backupBucket, pulse buckets), the
#   realm from the source hub's Keycloak (SOURCE_KEYCLOAK_NS, SOURCE_KEYCLOAK_SELECTOR).
#
# --realm also renders <out>/realm-values.yaml with lib/realm-to-values.py: the hub tenantRealms[] entry for the
# target fleet PR (clients, groups, groupMembers by e-mail, declared users without credentials); --domain-map
# rewrites the redirect URIs to the target hostnames.
#
# Without --execute the tool only PLANS: it probes which pods can run the dump and prints the exact
# commands (including the `gcloud sql export sql` alternative, which writes an object in the legacy
# project and therefore needs the coordinator's approval). With --execute it runs the reads.
# Everything lands in ${MIGRATE_HOME}/<slug>/modules/<ts>/ with sha256 sums, and (unless --no-upload) as an
# archive copy with a .sha256 sidecar in <target backups URL, or --to>/<slug>/modules/<module>/source-<ts>.sql.gz
# (<module>.archive-object). The restore object itself is the sanitized copy import-modules.sh uploads.
# shellcheck disable=SC2016  # the sh -c scripts run in the pod; their $VARS expand there, not here
set -euo pipefail
. "$(dirname "$0")/lib/common.sh"
. "$(dirname "$0")/lib/objects.sh"
require_slug "${1:-}"; shift || true
EXECUTE=0; ONLY=""; DO_PVC=0; DO_REALM=0; DO_BUCKETS=0; UPLOAD=1; SOURCE=legacy; TO=""; DOMAIN_MAP=(); FROM_EXPORTS=""
while [ $# -gt 0 ]; do case "$1" in
  --execute) EXECUTE=1; shift ;;
  --only) ONLY="$2"; shift 2 ;;
  --pvc) DO_PVC=1; shift ;;
  --realm) DO_REALM=1; shift ;;
  --buckets) DO_BUCKETS=1; shift ;;
  --no-upload) UPLOAD=0; shift ;;
  --source) SOURCE="$2"; shift 2 ;;
  --to) TO="${2%/}"; shift 2 ;;
  --provider) set_provider "$2"; shift 2 ;;
  --domain-map) DOMAIN_MAP+=(--domain-map "$2"); shift 2 ;;
  --from-exports) FROM_EXPORTS="${2%/}"; shift 2 ;;
  *) die "unknown flag $1" ;;
esac; done
case "$SOURCE" in legacy|axle) ;; *) die "--source must be legacy or axle" ;; esac
case "$TO" in ""|gs://*|az://*) ;; *) die "--to must be a gs:// or az:// prefix" ;; esac
case "$FROM_EXPORTS" in ""|gs://*/sql-exports/*) ;; *) die "--from-exports must be the gs://<bucket>/sql-exports/<TS> prefix final-delta-export.sh printed" ;; esac
[ -z "$FROM_EXPORTS" ] || [ "$SOURCE" = axle ] || die "--from-exports needs --source axle"
need kubectl jq gzip sha256sum python3
[ "$SOURCE" = legacy ] && need gcloud
OUT="$WORK/modules/$TS"; mkdir -p "$OUT"
PLAN="$OUT/plan.md"; : > "$PLAN"
plan() { printf '%s\n' "$*" | redact >> "$PLAN"; }
want() { [ -z "$ONLY" ] || grep -qw "$1" <<<"${ONLY//,/ }"; }
step "module data export for '$SLUG' from $SOURCE ($([ $EXECUTE = 1 ] && echo EXECUTE || echo PLAN ONLY)) -> $OUT"
plan "# Module data export plan: \`$SLUG\` ($TS, source $SOURCE)"; plan ""
# upload_dump <module> <file> <object name>  archive copy under the target backups URL (or --to), .sha256 beside it
upload_dump() {
  [ "$UPLOAD" = 1 ] || return 0
  local base obj rc=0; base="${TO:-$(tenant_object_url "$SLUG" backups)}"
  if [ -z "$TO" ]; then
    obj_bucket_exists "$base" || rc=$?
    [ "$rc" != 2 ] || die "cannot ask whether the target backups $base exists (expired login or missing permission)"
    [ "$rc" = 0 ] || { warn "target backups $base not found (Terraform not applied?); $2 stays local"; return 0; }
  fi
  obj="$base/$SLUG/modules/$1/$3"
  obj_put "$2" "$obj" && echo "$obj" > "$OUT/$1.archive-object" && log "uploaded $obj (+ .sha256)"
}

if [ "$SOURCE" = axle ]; then
  # ---- Axle source: module list from the source fleet, Axle database names, exec dump or module backup ------
  SMODS="$SOURCE_FLEET_DIR/spokes/$SLUG/modules.yaml"; [ -f "$SMODS" ] || die "no $SMODS (SOURCE_FLEET_DIR)"
  src_kubectl -n "$SOURCE_NS" get pod -o json > "$OUT/source-pods.json"
  SRC_BACKUPS=$(source_object_url backups)
  while IFS=$'\t' read -r mod engine db dumpname; do
    [ -n "$mod" ] || continue
    want "$mod" || { [ "$mod" = rag-api ] && want rag; } || continue
    plan "## $mod"; plan ""; plan "- source database \`$db\` ($engine), from \`$SMODS\`"
    # a running, non-hook pod of the module whose container has the client binary and the connection env
    where=""
    bin=pg_dump; [ "$engine" = mysql ] && bin=mysqldump
    [ -n "$FROM_EXPORTS" ] && { exported="$FROM_EXPORTS/$SLUG/$([ "$engine" = mysql ] && echo mysql || echo pg)/$db.sql.gz"; plan "- final delta: \`$exported\`"; }
    [ -n "$FROM_EXPORTS" ] || for pod in $(jq -r --arg m "$mod" '.items[] | select(.metadata.labels["axle.dev/module"]==$m and .metadata.labels["axle.dev/module-hook"]!="true" and .status.phase=="Running") | .metadata.name' "$OUT/source-pods.json"); do
      for c in $(jq -r --arg p "$pod" '.items[] | select(.metadata.name==$p) | .spec.containers[].name' "$OUT/source-pods.json"); do
        if [ "$engine" = mysql ]; then probe='command -v mysqldump >/dev/null && [ -n "$DB_HOST" ] && [ -n "$DB_DATABASE" ]'
        else probe='command -v pg_dump >/dev/null && { [ -n "$DATABASE_URL" ] || [ -n "$PG_DATABASE_URL" ] || [ -n "$PGHOST" ]; }'; fi
        if src_kubectl -n "$SOURCE_NS" exec "$pod" -c "$c" -- sh -c "$probe" </dev/null >/dev/null 2>&1; then where="$pod $c"; break 2; fi
      done
    done
    bk_prefix="$SRC_BACKUPS/$SLUG/modules/$mod"
    if [ -n "$FROM_EXPORTS" ]; then :
    elif [ -n "$where" ]; then
      pod=${where% *}; c=${where#* }
      plan "- dump over exec in \`$pod/$c\` ($bin; credentials stay in the pod)"
    else
      plan "- no source pod has $bin plus the connection env: the newest \`$bk_prefix/pre-upgrade-*.sql.gz\` (module PreSync backup) is used; cutover-day delta: final-delta-export.sh"
    fi
    if [ "$EXECUTE" = 1 ]; then
      if [ -n "$FROM_EXPORTS" ]; then
        obj_src obj_cp "$exported" "$OUT/$dumpname.sql.gz" </dev/null || { warn "$mod: no final-delta export $exported"; plan ""; continue; }
        echo "$exported" > "$OUT/$dumpname.source-object"
        log "$mod: final-delta export fetched ($exported)"
      elif [ -n "$where" ]; then
        log "dumping $mod from $pod/$c"
        if [ "$engine" = mysql ]; then
          src_kubectl -n "$SOURCE_NS" exec "$pod" -c "$c" -- sh -c 'MYSQL_PWD="$DB_PASSWORD" mysqldump --single-transaction --set-gtid-purged=OFF -h "$DB_HOST" -u "$DB_USERNAME" "$DB_DATABASE"' </dev/null | gzip -9 > "$OUT/$dumpname.sql.gz"
        else
          src_kubectl -n "$SOURCE_NS" exec "$pod" -c "$c" -- sh -c 'pg_dump --no-owner --no-privileges --format=plain ${DATABASE_URL:-$PG_DATABASE_URL}' </dev/null | gzip -9 > "$OUT/$dumpname.sql.gz"
        fi
      else
        key=$(obj_src obj_ls "$bk_prefix" </dev/null | grep -E '^pre-upgrade-[^/]*\.sql\.gz$' | sort | tail -1 || true)
        if [ -z "$key" ]; then warn "$mod: no exec route and no module backup under $bk_prefix/; plan only"; plan ""; continue; fi
        obj_src obj_cp "$bk_prefix/$key" "$OUT/$dumpname.sql.gz" </dev/null
        log "$mod: module backup $key fetched (age: the timestamp in its name; take a fresh one before the cutover)"
        echo "$bk_prefix/$key" > "$OUT/$dumpname.source-object"
      fi
      gzip -t "$OUT/$dumpname.sql.gz" || die "$mod: $OUT/$dumpname.sql.gz is not a valid gzip"
      sha256sum "$OUT/$dumpname.sql.gz" | cut -d' ' -f1 > "$OUT/$dumpname.sql.gz.sha256"
      log "$mod dump: $(human "$(stat -c %s "$OUT/$dumpname.sql.gz")") sha256 $(cat "$OUT/$dumpname.sql.gz.sha256"); tables: $(gzip -dc "$OUT/$dumpname.sql.gz" | grep -c '^CREATE TABLE' || true)"
      upload_dump "$mod" "$OUT/$dumpname.sql.gz" "source-$TS.sql.gz" </dev/null
    fi
    plan ""
  done < <(python3 - "$SMODS" "$SLUG" <<'PY'
import sys, yaml
f, slug = sys.argv[1:3]; us = slug.replace('-', '_')
names = {'planka': f'planka_{us}', 'twenty': f'twenty_{us}', 'mattermost': f'mattermost_{us}', 'open-webui': f'openwebui_{us}',
         'rag-api': f'{us}_rag', 'documenso': f'documenso_{us}', 'akaunting': f'akaunting_{us}'}
for m in (yaml.safe_load(open(f)) or {}).get('modules', []) or []:
    n = m.get('name')
    if n not in names or m.get('enabled', True) is False:
        continue
    db = (((m.get('values') or {}).get('database') or {}).get('name')) or names[n]
    print('\t'.join([n, 'mysql' if n == 'akaunting' else 'postgres', db, 'rag' if n == 'rag-api' else n]))
PY
)
fi

# ---- module -> {legacy database candidates, legacy deployment, DATABASE_URL env, pvc, mount} -------
# Names follow the legacy conventions observed in the inventory; nothing tenant-specific is fixed here.
declare -A DB_CANDIDATES=(
  [planka]="planka_${SLUG} planka_${SLUG_US}"
  [twenty]="twenty_${SLUG_US} twenty_${SLUG}"
  [rag]="${SLUG}_rag ${SLUG_US}_rag"
  [mattermost]="mattermost_${SLUG_US} mattermost_${SLUG} ${SLUG}_db ${SLUG_US}_db"
  [documenso]="documenso_${SLUG_US} documenso_${SLUG}"
  [filemanager]="filemanager_${SLUG_US} filemanager_${SLUG}"
  [akaunting]="akaunting_${SLUG_US} akaunting_${SLUG}"
)
declare -A DEPLOY=( [planka]=planka [twenty]="twenty-server twenty-crm twenty-worker" [rag]=rag-api [mattermost]=mattermost [documenso]=documenso [filemanager]=filemanager-backend [akaunting]=akaunting )
declare -A DB_ENV=( [planka]="DATABASE_URL PLANKA_DATABASE_URL" [twenty]="PG_DATABASE_URL DATABASE_URL" [rag]="DATABASE_URL RAG_DATABASE_URL" [mattermost]="MM_SQLSETTINGS_DATASOURCE" [documenso]="NEXT_PRIVATE_DATABASE_URL DATABASE_URL" [filemanager]="DATABASE_URL" [akaunting]="DB_HOST" )
declare -A PVC=( [planka]=planka-data [twenty]=twenty-local-storage [mattermost]=mattermost-data [akaunting]=akaunting-data [documenso]="" [rag]="" [filemanager]="" )
declare -A ENGINE=( [planka]=postgres [twenty]=postgres [rag]=postgres [mattermost]=postgres [documenso]=postgres [filemanager]=postgres [akaunting]=mysql )

if [ "$SOURCE" = legacy ]; then
legacy_kubectl -n "$LEGACY_NS" get deploy -o json > "$OUT/deployments.json"
dbs_present=$( { legacy gcloud sql databases list --instance "$LEGACY_PG_INSTANCE" --format='value(name)'; for i in $LEGACY_MYSQL_INSTANCES; do legacy gcloud sql databases list --instance "$i" --format='value(name)' | sed "s/$/ @$i/"; done; } 2>/dev/null )

running() { jq -r --arg n "$1" '.items[] | select(.metadata.name==$n and (.spec.replicas // 0) > 0) | .metadata.name' "$OUT/deployments.json"; }
pod_of() { legacy_kubectl -n "$LEGACY_NS" get pod -l "app=$1" --field-selector=status.phase=Running -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true; }
# probe_dump <pod> <engine> <env names...> -> "container env" when a container has the client binary and one of the env vars
probe_dump() {
  local pod=$1 engine=$2; shift 2; local bin=pg_dump; [ "$engine" = mysql ] && bin=mysqldump
  local c e
  for c in $(legacy_kubectl -n "$LEGACY_NS" get pod "$pod" -o jsonpath='{range .spec.containers[*]}{.name}{"\n"}{end}'); do
    for e in "$@"; do
      if legacy kubectl -n "$LEGACY_NS" exec "$pod" -c "$c" -- sh -c "command -v $bin >/dev/null && [ -n \"\$$e\" ]" >/dev/null 2>&1; then echo "$c $e"; return 0; fi
    done
  done
  return 1
}

for mod in planka twenty rag mattermost documenso filemanager akaunting; do
  want "$mod" || continue
  db=""; for cand in ${DB_CANDIDATES[$mod]}; do if grep -qx "$cand" <<<"$dbs_present" || grep -q "^$cand @" <<<"$dbs_present"; then db=$cand; break; fi; done
  dep=""; for d in ${DEPLOY[$mod]}; do [ -n "$(running "$d")" ] && { dep=$d; break; }; done
  [ -z "$db" ] && [ -z "$dep" ] && continue
  plan "## $mod"; plan ""
  plan "- legacy database: \`${db:-none found}\` (${ENGINE[$mod]}); running deployment: \`${dep:-none}\`; PVC: \`${PVC[$mod]:-none}\`"
  if [ -n "$db" ]; then
    pod=""; [ -n "$dep" ] && pod=$(pod_of "$dep")
    where=""
    # shellcheck disable=SC2086  # DB_ENV holds several env names
    [ -n "$pod" ] && where=$(probe_dump "$pod" "${ENGINE[$mod]}" ${DB_ENV[$mod]} || true)
    if [ -n "$where" ]; then
      c=${where% *}; e=${where#* }
      if [ "${ENGINE[$mod]}" = postgres ]; then
        cmd="kubectl -n $LEGACY_NS exec $pod -c $c -- sh -c 'pg_dump --no-owner --no-privileges --format=plain \"\$$e\"' | gzip -9 > $OUT/$mod.sql.gz"
      else
        cmd="kubectl -n $LEGACY_NS exec $pod -c $c -- sh -c 'mysqldump --single-transaction --set-gtid-purged=OFF -h \"\$DB_HOST\" -u \"\$DB_USERNAME\" -p\"\$DB_PASSWORD\" \"\$DB_DATABASE\"' | gzip -9 > $OUT/$mod.sql.gz"
      fi
      plan "- dump (read-only, credentials stay in the pod): \`$cmd\`"
      if [ $EXECUTE = 1 ]; then
        log "dumping $mod from $pod/$c"
        if [ "${ENGINE[$mod]}" = postgres ]; then
          legacy kubectl -n "$LEGACY_NS" exec "$pod" -c "$c" -- sh -c "pg_dump --no-owner --no-privileges --format=plain \"\$$e\"" | gzip -9 > "$OUT/$mod.sql.gz"
        else
          legacy kubectl -n "$LEGACY_NS" exec "$pod" -c "$c" -- sh -c 'mysqldump --single-transaction --set-gtid-purged=OFF -h "$DB_HOST" -u "$DB_USERNAME" -p"$DB_PASSWORD" "$DB_DATABASE"' | gzip -9 > "$OUT/$mod.sql.gz"
        fi
        sha256sum "$OUT/$mod.sql.gz" | cut -d' ' -f1 > "$OUT/$mod.sql.gz.sha256"
        log "$mod dump: $(human "$(stat -c %s "$OUT/$mod.sql.gz")") sha256 $(cat "$OUT/$mod.sql.gz.sha256"); tables: $(gzip -dc "$OUT/$mod.sql.gz" | grep -c '^CREATE TABLE' || true)"
        upload_dump "$mod" "$OUT/$mod.sql.gz" "legacy-$TS.sql.gz"
      fi
    else
      plan "- no legacy pod exposes a dump client plus the DSN for this database. Coordinator options:"
      plan "  1. \`gcloud sql export sql ${LEGACY_PG_INSTANCE} gs://<legacy-project-export-bucket>/$SLUG/$mod-$TS.sql.gz --database=$db --offload\` (read on the database, writes one object in the legacy project; needs approval and a bucket the instance SA can write)"
      plan "  2. a one-off read-only Job in \`$LEGACY_NS\` from the module-tools image with the module's DB Secret mounted, running the same pg_dump (creates a Job object in the legacy cluster: coordinator-run)"
    fi
  fi
  # PVC
  if [ "$DO_PVC" = 1 ] && [ -n "${PVC[$mod]}" ] && [ -n "$dep" ]; then
    pod=$(pod_of "$dep")
    mount=$(legacy_kubectl -n "$LEGACY_NS" get pod "$pod" -o json | jq -r --arg p "${PVC[$mod]}" '.spec.volumes[] | select(.persistentVolumeClaim.claimName==$p) | .name' | head -1)
    cinfo=$(legacy_kubectl -n "$LEGACY_NS" get pod "$pod" -o json | jq -r --arg v "$mount" '.spec.containers[] | . as $c | .volumeMounts[]? | select(.name==$v) | "\($c.name) \(.mountPath)"' | head -1)
    if [ -n "$cinfo" ]; then
      c=${cinfo% *}; mp=${cinfo#* }
      if legacy kubectl -n "$LEGACY_NS" exec "$pod" -c "$c" -- sh -c 'command -v tar' >/dev/null 2>&1; then
        plan "- PVC \`${PVC[$mod]}\` mounted at \`$mp\` in \`$pod/$c\`: \`kubectl exec ... -- tar -C $mp -cf - . | gzip > $OUT/$mod-pvc.tar.gz\`"
        if [ $EXECUTE = 1 ]; then
          legacy kubectl -n "$LEGACY_NS" exec "$pod" -c "$c" -- tar -C "$mp" -cf - . 2>/dev/null | gzip > "$OUT/$mod-pvc.tar.gz" || true
          sha256sum "$OUT/$mod-pvc.tar.gz" | cut -d' ' -f1 > "$OUT/$mod-pvc.tar.gz.sha256"
          log "$mod PVC: $(human "$(stat -c %s "$OUT/$mod-pvc.tar.gz")")"
          upload_dump "$mod-pvc" "$OUT/$mod-pvc.tar.gz" "legacy-$TS-pvc.tar.gz" || true
        fi
      else
        plan "- PVC \`${PVC[$mod]}\`: the pod image has no shell/tar (e.g. Mattermost). Coordinator: a one-off read-only pod mounting the PVC (RWO: same node or after the workload is paused at cutover) running \`tar -cf -\`; or restore from the daily disk snapshot."
      fi
    fi
  fi
  plan ""
done
fi

# ---- Keycloak realm -----------------------------------------------------------------------------
if [ "$DO_REALM" = 1 ]; then
  if [ "$SOURCE" = axle ]; then R="${AXLE_REALM_PREFIX}${SLUG}"; KC_NS=$SOURCE_KEYCLOAK_NS; KC_SEL=$SOURCE_KEYCLOAK_SELECTOR; KCX=src_kubectl
  else R="${LEGACY_REALM_PREFIX}${SLUG}"; KC_NS=$LEGACY_KEYCLOAK_NS; KC_SEL=$LEGACY_KEYCLOAK_SELECTOR; KCX=legacy_kubectl; fi
  plan "## Keycloak realm \`$R\`"; plan ""
  plan "- kcadm read (realm, clients, groups and their members, roles, users; no credentials exportable). Users receive new temporary passwords on Axle (Control API / realm bootstrap) or sign in through the broker; \`realm-values.yaml\` is the target tenantRealms[] entry."
  if [ $EXECUTE = 1 ]; then
    KC_POD=$($KCX -n "$KC_NS" get pod -l "$KC_SEL" --field-selector=status.phase=Running -o jsonpath='{.items[0].metadata.name}')
    $KCX -n "$KC_NS" exec "$KC_POD" -- sh -c '
      # axle-migrate:allow-redirect (kcadm config in /tmp for the duration of the read)
      CFG=/tmp/kcadm-exp-$$.config; K=/opt/keycloak/bin/kcadm.sh; R='"$R"'
      U="${KEYCLOAK_ADMIN:-$KC_BOOTSTRAP_ADMIN_USERNAME}"; P="${KEYCLOAK_ADMIN_PASSWORD:-$KC_BOOTSTRAP_ADMIN_PASSWORD}"
      $K config credentials --server http://localhost:8080 --realm master --user "$U" --password "$P" --config $CFG >/dev/null 2>&1 || { echo "{\"error\":\"login failed\"}"; exit 0; }
      echo "{\"realm\":"; $K get realms/$R --config $CFG; echo ",\"clients\":"; $K get clients -r $R --config $CFG; echo ",\"groups\":"; $K get groups -r $R --config $CFG
      echo ",\"roles\":"; $K get roles -r $R --config $CFG; echo ",\"users\":"; $K get users -r $R --config $CFG --fields id,username,email,firstName,lastName,enabled,groups,requiredActions
      echo ",\"group_members\":{"; sep=""
      $K get groups -r $R --config $CFG --fields id,name --format csv --noquotes 2>/dev/null | while IFS=, read -r gid gname; do
        [ -n "$gid" ] || continue; printf "%s\"%s\":" "$sep" "$gname"; $K get "groups/$gid/members" -r $R --config $CFG --fields username,email; sep=","
      done
      echo "}}"
      rm -f $CFG' > "$OUT/realm-export.raw.json" 2>/dev/null || warn "realm read failed"
    # client secrets are part of the client representation: strip them before anything reads the file
    python3 - "$OUT/realm-export.raw.json" "$OUT/realm-export.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
for c in d.get('clients', []) or []:
    for k in ('secret', 'registrationAccessToken'):
        c.pop(k, None)
    for a in list((c.get('attributes') or {}).keys()):
        if 'secret' in a.lower() or 'key' in a.lower():
            c['attributes'][a] = '<redacted>'
json.dump(d, open(sys.argv[2], 'w'), indent=1)
print(json.dumps({'clients': [c.get('clientId') for c in d.get('clients', [])], 'users': len(d.get('users', []) or []), 'groups': len(d.get('groups', []) or [])}))
PY
    rm -f "$OUT/realm-export.raw.json"
    log "realm export written (client secrets stripped): $OUT/realm-export.json"
    python3 "$LIB_DIR/realm-to-values.py" "$OUT/realm-export.json" --slug "$SLUG" ${DOMAIN_MAP[@]+"${DOMAIN_MAP[@]}"} --out "$OUT/realm-values.yaml" \
      && log "tenantRealms[] entry for the target fleet PR: $OUT/realm-values.yaml"
  fi
  plan ""
fi

# ---- buckets ---------------------------------------------------------------------------------------
BUCKET_FAILS=0
if [ "$DO_BUCKETS" = 1 ]; then
  plan "## Buckets"; plan ""
  # documenso: the e-sign uploads bucket (<legacy prefix><slug>-documenso -> <axle>-<slug>-documenso, Terraform
  # tenant_documenso); object keys must stay byte-identical because DocumentData rows store them.
  for purpose in docs datasets dashboards filemanager documenso; do
    # --only narrows the buckets too (--only documenso --buckets copies the e-sign bucket alone, without
    # re-syncing docs/datasets that Axle has written to since the first import).
    [ -n "$ONLY" ] && ! want "$purpose" && continue
    dst=$(tenant_object_url "$SLUG" "$purpose")
    if [ "$SOURCE" = axle ]; then
      src=$(source_object_url "$purpose"); rc=0; obj_src obj_bucket_exists "$src" || rc=$?
      [ "$rc" != 2 ] || die "cannot ask whether the source bucket $src exists (expired source login or missing permission)"
      [ "$rc" = 0 ] || continue
    else
      src="gs://${LEGACY_BUCKET_PREFIX}${SLUG}-${purpose}"; legacy gcloud storage ls "$src/" >/dev/null 2>&1 || continue
    fi
    # Builder output on the target docs container is not source data (#1228). Unset means those three
    # prefixes. Set OBJECTS_PROTECT_PREFIXES empty to copy them. A set value applies to every bucket.
    if [ "$purpose" = docs ] && [ -z "${OBJECTS_PROTECT_PREFIXES+x}" ]; then
      OBJECTS_PROTECT_PREFIXES='website/dev/,website/prod/,site/'
      DOCS_PROTECT_DEFAULTED=1
      log "docs sync leaves $OBJECTS_PROTECT_PREFIXES in place on the target; set OBJECTS_PROTECT_PREFIXES empty to copy them"
    fi
    stage="$WORK/buckets/$purpose"
    plan "- \`$src\` -> \`$stage\` (source identity) -> \`$dst\` (target identity: $(case "$dst" in az://*) echo 'azcopy sync --put-md5' ;; *) echo 'gcloud storage rsync -r' ;; esac)); names and MD5s compared into \`buckets/$purpose/verify.json\`; no identity spans both sides"
    if [ $EXECUTE = 1 ]; then
      mkdir -p "$stage"
      if [ "$SOURCE" = axle ]; then obj_src obj_sync_down "$src" "$stage" && log "staged $src ($(du -sh "$stage" | cut -f1))"
      else legacy gcloud storage rsync -r "$src" "$stage" >/dev/null 2>&1 && log "staged $src ($(du -sh "$stage" | cut -f1))"; fi
      rc=0; [ "$dst" = "$src" ] || { obj_bucket_exists "$dst" || rc=$?; }
      [ "$rc" != 2 ] || die "cannot ask whether the target $dst exists (expired login or missing permission)"
      if [ "$dst" = "$src" ]; then warn "$dst is the source bucket itself (FLEET_DIR = the source fleet?); staged only, nothing written back"
      elif [ "$rc" = 0 ]; then
        obj_sync "$stage" "$dst" && log "synced -> $dst"
        if v=$(obj_verify "$stage" "$dst" "$OUT/buckets/$purpose/verify.json"); then log "verified $dst: $v"
        else warn "verification of $dst failed: $v (see $OUT/buckets/$purpose/verify.json)"; BUCKET_FAILS=$((BUCKET_FAILS+1)); fi
      else warn "$dst does not exist yet (Terraform tenant module); staged only"; fi
    fi
    if [ "${DOCS_PROTECT_DEFAULTED:-0}" = 1 ]; then unset OBJECTS_PROTECT_PREFIXES DOCS_PROTECT_DEFAULTED; fi
  done
  plan ""
fi

set_latest "$OUT" modules
log "plan: $PLAN"; cat "$PLAN" >&2
[ "$BUCKET_FAILS" = 0 ] || die "$BUCKET_FAILS bucket(s) failed the name/MD5 comparison"
