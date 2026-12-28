#!/usr/bin/env bash
# documenso-dry-run.sh --dump <legacy.sql.gz> [--objects <dir>] [--tools-image <ref>] [--image <ref>] [--keep]
#
# Local dry run of the Documenso module restore (modules/documenso), on the operator's machine with
# Docker, nothing in any cloud project touched:
#
#   1. lib/sanitize-dump.py on the dump (what import-modules.sh uploads);
#   2. Postgres 16 with TLS on (Cloud SQL is ENCRYPTED_ONLY), role documenso_dryrun NOSUPERUSER
#      NOCREATEDB NOCREATEROLE owning database documenso_dryrun, CONNECT revoked from PUBLIC (what the
#      module-authoring provisioning + sql-hardening leave);
#   3. the module's own migrations/restore.sh (file:// source) as that role, over TLS;
#   4. row counts of every table: COPY rows in the dump == rows in the database;
#   5. the module image (default: the digest in modules/documenso/chart/values.yaml) as uid 1001 on a
#      read-only root with /tmp only, a throwaway self-signed signing certificate, the database over
#      TLS, a mock OIDC discovery document and, with --objects <dir> (a copy of the legacy bucket, one
#      sub-directory per bucket named "documenso"), an S3 gateway (versitygw) serving it; Prisma must
#      report no failed migration and /api/health must be ok;
#   6. the module's verify/verify.sh (health, certificate, SSO authorize URL, S3 list with --objects)
#      in --tools-image (the module-tools image, or by default alpine with curl/jq/bash added);
#   7. every envelope item PDF fetched through the recipient-token route (/api/files/token/...),
#      expecting %PDF: proves BYTES_64 rows and, with --objects, S3_PATH keys resolve.
#
# Recipient tokens, keys and passwords stay inside the containers and shell variables; the output
# carries counts, statuses and HTTP codes only. Containers and the scratch dir are removed unless --keep.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; repo="$(cd "$here/../.." && pwd)"; mod="$repo/modules/documenso"
DUMP=""; OBJECTS=""; TOOLS_IMAGE=""; IMAGE=""; KEEP=0
while [ $# -gt 0 ]; do case "$1" in
  --dump) DUMP="$2"; shift 2 ;;
  --objects) OBJECTS="$2"; shift 2 ;;
  --tools-image) TOOLS_IMAGE="$2"; shift 2 ;;
  --image) IMAGE="$2"; shift 2 ;;
  --keep) KEEP=1; shift ;;
  *) echo "unknown flag $1" >&2; sed -n '2p' "$0" >&2; exit 2 ;;
esac; done
[ -f "$DUMP" ] || { echo "--dump <legacy.sql.gz> is required" >&2; exit 2; }
command -v docker >/dev/null || { echo "docker is required" >&2; exit 2; }
IMAGE="${IMAGE:-$(python3 -c "import yaml,sys; print(yaml.safe_load(open(sys.argv[1]))['image'])" "$mod/chart/values.yaml")}"
log() { printf '[documenso-dry-run] %s\n' "$*"; }
die() { printf '[documenso-dry-run] ERROR %s\n' "$*" >&2; exit 1; }

# Docker Desktop / Colima share $HOME with the VM, not /tmp.
umask 077
W=$(mktemp -d "${HOME}/.documenso-dry-run.XXXXXX"); chmod 755 "$W"
NET="dso-dryrun-$$"; PG="dso-pg-$$"; APP="dso-app-$$"; S3="dso-s3-$$"; OIDC="dso-oidc-$$"; TOOLS="dso-tools-$$"
cleanup() {
  [ "$KEEP" = 1 ] && { log "kept: containers $PG $APP $S3 $OIDC $TOOLS on network $NET, scratch $W"; return; }
  docker rm -f "$PG" "$APP" "$S3" "$OIDC" "$TOOLS" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$W"
}
trap cleanup EXIT
docker network create "$NET" >/dev/null
# One tools container (curl, jq, bash) for the HTTP steps: the module-tools image or alpine.
TOOLS_IMAGE="${TOOLS_IMAGE:-alpine:3.22}"
docker run -d --name "$TOOLS" --network "$NET" --user 0 -v "$mod/verify:/scripts:ro" --entrypoint sh "$TOOLS_IMAGE" -c 'sleep 3600' >/dev/null
docker exec "$TOOLS" sh -c 'command -v curl >/dev/null && command -v jq >/dev/null && command -v bash >/dev/null || apk add -q --no-cache bash curl jq >/dev/null' \
  || die "tools image needs curl, jq and bash (or apk)"

log "1/7 sanitize $(basename "$DUMP")"
python3 "$here/lib/sanitize-dump.py" --in "$DUMP" --out "$W/clean.sql.gz" 2>&1 | sed 's/^/  /'
chmod 644 "$W/clean.sql.gz"

log "2/7 Postgres 16 with TLS, non-superuser module role"
openssl rand -hex 20 > "$W/dbpw"
docker run -d --name "$PG" --network "$NET" -e POSTGRES_PASSWORD="$(openssl rand -hex 16)" postgres:16 \
  -c ssl=on -c ssl_cert_file=/etc/ssl/certs/ssl-cert-snakeoil.pem -c ssl_key_file=/etc/ssl/private/ssl-cert-snakeoil.key >/dev/null
for _ in $(seq 1 30); do docker exec "$PG" pg_isready -U postgres >/dev/null 2>&1 && break; sleep 1; done
sleep 2
docker exec -i "$PG" psql -U postgres -v ON_ERROR_STOP=1 -q -v pw="$(cat "$W/dbpw")" <<'SQL'
CREATE ROLE documenso_dryrun LOGIN PASSWORD :'pw' NOSUPERUSER NOCREATEDB NOCREATEROLE;
CREATE DATABASE documenso_dryrun OWNER documenso_dryrun;
REVOKE CONNECT ON DATABASE documenso_dryrun FROM PUBLIC;
GRANT CONNECT ON DATABASE documenso_dryrun TO postgres;
SQL
pgenv=(-e PGHOST="$PG" -e PGPORT=5432 -e PGDATABASE=documenso_dryrun -e PGUSER=documenso_dryrun -e PGPASSWORD="$(cat "$W/dbpw")" -e PGSSLMODE=require)

log "3/7 migrations/restore.sh as the module role (TLS)"
docker run --rm --network "$NET" --user 1000:1000 --read-only --tmpfs /tmp "${pgenv[@]}" \
  -e RESTORE_OBJECT=file:///dump/clean.sql.gz -v "$mod/migrations:/scripts:ro" -v "$W:/dump:ro" \
  postgres:16 bash /scripts/restore.sh | sed 's/^/  /'
[ "${PIPESTATUS[0]}" = 0 ] || die "restore.sh failed"

log "4/7 row counts: dump COPY rows vs database"
python3 - "$W/clean.sql.gz" > "$W/dump-counts.tsv" <<'PY'
import gzip, re, sys
n, cur = {}, None
for line in gzip.open(sys.argv[1], "rt", encoding="utf-8", errors="replace"):
    if cur is None:
        m = re.match(r'^COPY (\S+) ', line)
        if m: cur = m.group(1); n[cur] = 0
    elif line.startswith("\\."): cur = None
    else: n[cur] += 1
for t, c in sorted(n.items()): print(f"{t}\t{c}")
PY
mismatch=0; tables=0; rows=0
while IFS=$'\t' read -r t c; do
  got=$(docker exec "$PG" psql -U postgres -d documenso_dryrun -tAc "select count(*) from $t")
  tables=$((tables+1)); rows=$((rows+c))
  [ "$got" = "$c" ] || { log "  MISMATCH $t dump=$c db=$got"; mismatch=1; }
done < "$W/dump-counts.tsv"
[ "$mismatch" = 0 ] || die "row counts differ"
log "  $tables tables, $rows rows, all equal"
docker exec "$PG" psql -U postgres -d documenso_dryrun -tA -F' ' -c \
  'select $$  envelopes:$$, status, count(*) from "Envelope" group by status order by status' \
  -c 'select $$  documentData:$$, type, count(*) from "DocumentData" group by type order by type' \
  -c 'select $$  latest migration:$$, max(migration_name) from _prisma_migrations where finished_at is not null'

log "5/7 Documenso $IMAGE (uid 1001, read-only root)"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=documenso dry run" -keyout "$W/t.key" -out "$W/t.crt" 2>/dev/null
openssl rand -hex 12 > "$W/t.pass"
mkdir -p "$W/cert"; chmod 755 "$W/cert"
openssl pkcs12 -export -inkey "$W/t.key" -in "$W/t.crt" -out "$W/cert/cert.p12" -passout file:"$W/t.pass" 2>/dev/null
chmod 644 "$W/cert/cert.p12"
mkdir -p "$W/oidc/realms/client-dryrun/.well-known"; chmod -R 755 "$W/oidc"
iss="http://$OIDC:8000/realms/client-dryrun"
printf '{"issuer":"%s","authorization_endpoint":"%s/protocol/openid-connect/auth","token_endpoint":"%s/protocol/openid-connect/token","userinfo_endpoint":"%s/protocol/openid-connect/userinfo","jwks_uri":"%s/protocol/openid-connect/certs","scopes_supported":["openid","email","profile"],"response_types_supported":["code"],"code_challenge_methods_supported":["S256"]}' \
  "$iss" "$iss" "$iss" "$iss" "$iss" > "$W/oidc/realms/client-dryrun/.well-known/openid-configuration"
chmod 644 "$W/oidc/realms/client-dryrun/.well-known/openid-configuration"
docker run -d --name "$OIDC" --network "$NET" -v "$W/oidc:/srv:ro" -w /srv python:3.12-alpine python -m http.server 8000 >/dev/null
dsn="postgresql://documenso_dryrun:$(cat "$W/dbpw")@$PG:5432/documenso_dryrun?sslmode=require"
s3env=(-e NEXT_PUBLIC_UPLOAD_TRANSPORT=database)
if [ -n "$OBJECTS" ]; then
  [ -d "$OBJECTS/documenso" ] || die "--objects <dir> must contain a sub-directory 'documenso' (the bucket copy)"
  openssl rand -hex 16 > "$W/s3secret"
  docker run -d --name "$S3" --network "$NET" -e ROOT_ACCESS_KEY=dryrun -e ROOT_SECRET_KEY="$(cat "$W/s3secret")" \
    -v "$(cd "$OBJECTS" && pwd):/data:ro" versity/versitygw:latest posix /data >/dev/null
  # The local gateway validates the SigV4 region; GCS accepts the module default "auto".
  s3env=(-e NEXT_PUBLIC_UPLOAD_TRANSPORT=s3 -e NEXT_PRIVATE_UPLOAD_ENDPOINT="http://$S3:7070" -e NEXT_PRIVATE_UPLOAD_REGION=us-east-1
         -e NEXT_PRIVATE_UPLOAD_FORCE_PATH_STYLE=true -e NEXT_PRIVATE_UPLOAD_BUCKET=documenso
         -e NEXT_PRIVATE_UPLOAD_ACCESS_KEY_ID=dryrun -e NEXT_PRIVATE_UPLOAD_SECRET_ACCESS_KEY="$(cat "$W/s3secret")")
fi
docker run -d --name "$APP" --network "$NET" --user 1001:1001 --read-only --tmpfs /tmp:rw,exec,size=512m \
  --cap-drop ALL --security-opt no-new-privileges -v "$W/cert:/opt/documenso:ro" \
  -e HOME=/tmp -e npm_config_cache=/tmp/.npm -e PORT=3000 -e DOCUMENSO_DISABLE_TELEMETRY=true \
  -e NEXT_PUBLIC_WEBAPP_URL=http://documenso.dryrun.invalid -e NEXTAUTH_URL=http://documenso.dryrun.invalid \
  -e NEXT_PRIVATE_INTERNAL_WEBAPP_URL=http://127.0.0.1:3000 \
  -e NEXTAUTH_SECRET="$(openssl rand -hex 32)" -e NEXT_PRIVATE_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
  -e NEXT_PRIVATE_ENCRYPTION_SECONDARY_KEY="$(openssl rand -hex 32)" \
  -e NEXT_PRIVATE_DATABASE_URL="$dsn" -e NEXT_PRIVATE_DIRECT_DATABASE_URL="$dsn" \
  -e NEXT_PRIVATE_SIGNING_TRANSPORT=local -e NEXT_PRIVATE_SIGNING_LOCAL_FILE_PATH=/opt/documenso/cert.p12 \
  -e NEXT_PRIVATE_SIGNING_PASSPHRASE="$(cat "$W/t.pass")" "${s3env[@]}" \
  -e NEXT_PRIVATE_OIDC_WELL_KNOWN="$iss/.well-known/openid-configuration" -e NEXT_PRIVATE_OIDC_CLIENT_ID=documenso \
  -e NEXT_PRIVATE_OIDC_CLIENT_SECRET=dry-run -e NEXT_PUBLIC_DISABLE_EMAIL_PASSWORD_SIGNUP=true \
  "$IMAGE" >/dev/null
up=0; for _ in $(seq 1 60); do
  docker exec "$TOOLS" curl -fsS -o /dev/null "http://$APP:3000/api/health" 2>/dev/null && { up=1; break; }; sleep 3; done
[ "$up" = 1 ] || { docker logs "$APP" 2>&1 | tail -20; die "server did not start"; }
docker logs "$APP" 2>&1 | grep -E 'migrations found|No pending migrations|migrations? (have been )?applied|Error: P[0-9]+' | sed 's/^/  /'
! docker logs "$APP" 2>&1 | grep -qE 'Error: P3[0-9]{3}|migration .* failed' || die "Prisma migration failure"

log "6/7 verify/verify.sh"
s3v=(-e CHECK_STORAGE=false)
[ -n "$OBJECTS" ] && s3v=(-e CHECK_STORAGE=true -e S3_ENDPOINT="http://$S3:7070" -e S3_REGION=us-east-1 -e S3_BUCKET=documenso
                          -e S3_ACCESS_KEY_ID=dryrun -e S3_SECRET_ACCESS_KEY="$(cat "$W/s3secret")")
docker exec -e APP_URL="http://$APP:3000" -e PUBLIC_URL=http://documenso.dryrun.invalid -e OIDC_ISSUER="$iss" \
  -e OIDC_CLIENT_ID=documenso -e OIDC_REDIRECT_PATH=/api/auth/callback/oidc "${s3v[@]}" "$TOOLS" bash /scripts/verify.sh | sed 's/^/  /'
[ "${PIPESTATUS[0]}" = 0 ] || die "verify.sh failed"

log "7/7 envelope item PDFs through the recipient-token route"
docker exec "$PG" psql -U postgres -d documenso_dryrun -tA -F' ' -c \
  'select r.token, e.id, i.id, i."documentDataId", d.type, e.status from "EnvelopeItem" i
     join "Envelope" e on e.id = i."envelopeId" join "DocumentData" d on d.id = i."documentDataId"
     join lateral (select token from "Recipient" where "envelopeId" = e.id order by id limit 1) r on true' > "$W/items"
docker cp "$W/items" "$TOOLS:/tmp/items" >/dev/null
docker exec "$TOOLS" bash -c '
  bad=0; n=0
  while read -r tok env item dd typ st; do
    n=$((n+1)); code=$(curl -sS -o /tmp/p -w "%{http_code}" "http://'"$APP"':3000/api/files/token/$tok/envelope/$env/envelopeItem/$item/dataId/$dd/current/item.pdf" 2>/dev/null || echo 000)
    magic=$(head -c 5 /tmp/p 2>/dev/null); size=$(stat -c %s /tmp/p 2>/dev/null || echo 0)
    if [ "$code" = 200 ] && [ "$magic" = "%PDF-" ]; then echo "  PASS $typ $st $size bytes"; else echo "  FAIL $typ $st HTTP $code"; bad=$((bad+1)); fi
  done < /tmp/items; rm -f /tmp/items /tmp/p
  echo "  $n item(s), $bad failed"; [ "$bad" = 0 ]' 2>/dev/null || {
  [ -z "$OBJECTS" ] && log "  (S3_PATH items fail without --objects <bucket copy>)"; die "document fetch failed"; }
log "dry run green"
