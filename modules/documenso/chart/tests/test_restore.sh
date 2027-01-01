#!/usr/bin/env bash
# migrations/restore.sh without a database: psql is a stub that records every statement, so the
# order (drop schema, replay with ON_ERROR_STOP, counts), the file:// source and the refusal of an
# unsanitized dump are checked on any runner. The live replay (Postgres 16, TLS, non-superuser
# module role, the legacy dump) is tools/migrate/documenso-dry-run.sh.
source "$(dirname "$0")/lib.sh"
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin" "$work/tmp" "$work/hooks" "$work/store"
cp "${MODULE_DIR}/migrations/restore.sh" "$work/hooks/restore.sh"
if [ -f "${MODULE_DIR}/migrations/restore-once.sh" ]; then
  cp "${MODULE_DIR}/migrations/restore-once.sh" "$work/hooks/restore-once.sh"
fi
cat > "$work/hooks/axle-objects.sh" <<'EOF'
axle_objects() {
  case "$1" in
    get) [ -f "$FAKE_STORE/${2##*/}" ] || { echo "objects: 404" >&2; return 1; }; cp "$FAKE_STORE/${2##*/}" "$3" ;;
    stat) [ -f "$FAKE_STORE/${2##*/}" ] && echo 7 || true ;;
    put) cp "$3" "$FAKE_STORE/${2##*/}"; echo 42 ;;
  esac
}
axle_objects_join() { printf '%s/%s' "${1%/}" "$2"; }
EOF
cat > "$work/bin/psql" <<'EOF'
#!/usr/bin/env bash
# records argv and stdin; answers the count queries
printf 'ARGS %s\n' "$*" >> "$PSQL_LOG"
if printf '%s\n' "$*" | grep -q -- '-qtA' && ! printf '%s\n' "$*" | grep -q -- '-v k='; then
  while IFS= read -r line; do
    printf 'STDIN %s\n' "$line" >> "$PSQL_LOG"
    case "$line" in
      *pg_advisory_lock*|*pg_advisory_unlock*) echo 1 ;;
    esac
  done
  exit 0
fi
if [ ! -t 0 ]; then
  sed 's/^/STDIN /' >> "$PSQL_LOG"
fi
if printf '%s\n' "$*" | grep -q -- "-v k="; then
  [ -f "$MARKER_FILE" ] && cat "$MARKER_FILE"
  exit 0
fi
case "$*" in *information_schema.tables*) echo 52 ;; *_prisma_migrations*) echo 20260622120000_x ;; *json_build_object*) echo '{"users":3}' ;; esac
EOF
chmod +x "$work/bin/psql"
export PATH="$work/bin:$PATH" PSQL_LOG="$work/psql.log" TMPDIR="$work/tmp" MARKER_FILE="$work/marker" FAKE_STORE="$work/store"
export PGHOST=db PGPORT=5432 PGDATABASE=documenso_alpha PGUSER=documenso_alpha PGPASSWORD=x
dump_body() {
  printf '%s\n' '--' '-- PostgreSQL database dump' '--' \
    'CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;' \
    'CREATE TABLE public."User" (id int);' \
    '--' '-- PostgreSQL database dump complete' '--'
}
dump_body | gzip > "$work/clean.sql.gz"
RESTORE_OBJECT="file://$work/clean.sql.gz" bash "${MODULE_DIR}/migrations/restore.sh" > "$work/out" 2>&1 || { cat "$work/out"; fail "restore of a clean dump failed"; }
grep -q 'restore complete; tables after: 52' "$work/out" || fail "no completion line: $(cat "$work/out")"
drop=$(grep -n 'STDIN DROP SCHEMA public CASCADE;' "$PSQL_LOG" | head -1 | cut -d: -f1)
replay=$(grep -n 'STDIN CREATE TABLE public."User"' "$PSQL_LOG" | head -1 | cut -d: -f1)
[ -n "$drop" ] && [ -n "$replay" ] && [ "$drop" -lt "$replay" ] || fail "schema must be dropped before the replay ($(cat "$PSQL_LOG"))"
grep -q -- '--single-transaction' "$PSQL_LOG" || fail "replay must run in one transaction"
grep -q 'ON_ERROR_STOP=1' "$PSQL_LOG" || fail "replay must run with ON_ERROR_STOP"
[ -z "$(find "$work/tmp" -name 'axle-restore.*' -print -quit)" ] || fail "working copy must be removed"
# An unsanitized gcloud sql export is refused before anything is dropped.
: > "$PSQL_LOG"
printf '%s\n' '-- PostgreSQL database dump' '\restrict abc' 'GRANT ALL ON SCHEMA public TO cloudsqlsuperuser;' '-- PostgreSQL database dump complete' | gzip > "$work/raw.sql.gz"
! RESTORE_OBJECT="file://$work/raw.sql.gz" bash "${MODULE_DIR}/migrations/restore.sh" > "$work/out" 2>&1 || fail "unsanitized dump must be refused"
grep -q 'not sanitized' "$work/out" || fail "refusal must name the sanitizer"
! grep -q 'DROP SCHEMA' "$PSQL_LOG" || fail "nothing may be dropped for a refused dump"
# A Flexible Server dump (GRANT to azure_pg_admin, no \restrict guard) is refused the same way.
printf '%s\n' '-- PostgreSQL database dump' 'GRANT ALL ON SCHEMA public TO azure_pg_admin;' '-- PostgreSQL database dump complete' | gzip > "$work/raw-azure.sql.gz"
! RESTORE_OBJECT="file://$work/raw-azure.sql.gz" bash "${MODULE_DIR}/migrations/restore.sh" > "$work/out" 2>&1 || fail "unsanitized Flexible Server dump must be refused"
grep -q 'not sanitized' "$work/out" || fail "azure refusal must name the sanitizer"
! grep -q 'DROP SCHEMA' "$PSQL_LOG" || fail "nothing may be dropped for a refused azure dump"
# Anything but gs:// or file:// is refused.
! RESTORE_OBJECT="https://example.com/x.sql.gz" bash "${MODULE_DIR}/migrations/restore.sh" >/dev/null 2>&1 || fail "https source must be refused"
printf 'not gzip' > "$work/bad.sql.gz"
! RESTORE_OBJECT="file://$work/bad.sql.gz" bash "${MODULE_DIR}/migrations/restore.sh" >/dev/null 2>&1 || fail "non-gzip must be refused"
! grep -q 'DROP SCHEMA' "$PSQL_LOG" || fail "non-gzip must not drop the schema"

db_touched() { grep -qE 'DROP SCHEMA|CREATE SCHEMA public' "$PSQL_LOG"; }

# Truncated dump, non-dump gzip, and checksum mismatch leave the database untouched.
: > "$PSQL_LOG"
printf '%s\n' '--' '-- PostgreSQL database dump' '--' 'CREATE TABLE public."User" (id int);' | gzip > "$work/trunc.sql.gz"
! RESTORE_OBJECT="file://$work/trunc.sql.gz" bash "$work/hooks/restore.sh" > "$work/out" 2>&1 || fail "truncated dump must fail"
db_touched && fail "truncated dump touched the database: $(cat "$PSQL_LOG") $(cat "$work/out")"

: > "$PSQL_LOG"
printf 'not a dump\n' | gzip > "$work/notes.sql.gz"
! RESTORE_OBJECT="file://$work/notes.sql.gz" bash "$work/hooks/restore.sh" > "$work/out" 2>&1 || fail "non-dump gzip must fail"
db_touched && fail "non-dump gzip touched the database: $(cat "$PSQL_LOG") $(cat "$work/out")"

dump_body | gzip > "$work/store/badsum.sql.gz"
printf '%s  %s\n' "$(printf 'other' | sha256sum | cut -d' ' -f1)" badsum.sql.gz > "$work/store/badsum.sql.gz.sha256"
: > "$PSQL_LOG"
! RESTORE_OBJECT="gs://bucket/badsum.sql.gz" bash "$work/hooks/restore.sh" > "$work/out" 2>&1 || fail "checksum mismatch must fail"
db_touched && fail "checksum mismatch touched the database: $(cat "$PSQL_LOG")"

[ -f "$work/hooks/restore-once.sh" ] || fail "restore-once.sh is missing"
dump_body | gzip > "$work/store/once.sql.gz"
printf '%s  %s\n' "$(sha256sum "$work/store/once.sql.gz" | cut -d' ' -f1)" once.sql.gz > "$work/store/once.sql.gz.sha256"
: > "$PSQL_LOG"; rm -f "$MARKER_FILE"
RESTORE_OBJECT="gs://bucket/once.sql.gz" bash "$work/hooks/restore-once.sh" > "$work/out" 2>&1 || { cat "$work/out"; fail "first restore-once failed"; }
grep -q 'restore complete' "$work/out" || fail "first restore-once did not restore: $(cat "$work/out")"
printf '%s\n' "gs://bucket/once.sql.gz" > "$MARKER_FILE"
: > "$PSQL_LOG"
RESTORE_OBJECT="gs://bucket/once.sql.gz" bash "$work/hooks/restore-once.sh" > "$work/out" 2>&1 || { cat "$work/out"; fail "second restore-once failed"; }
grep -q 'restore complete' "$work/out" && fail "second sync restored again: $(cat "$work/out")"
db_touched && fail "second sync touched the database: $(cat "$PSQL_LOG")"
RESTORE_FORCE=true RESTORE_OBJECT="gs://bucket/once.sql.gz" bash "$work/hooks/restore-once.sh" > "$work/out" 2>&1 || { cat "$work/out"; fail "forced re-run failed"; }
grep -q 'restore complete' "$work/out" || fail "RESTORE_FORCE did not restore again: $(cat "$work/out")"

grep -q 'force:' "${CHART_DIR}/values.yaml" || fail "values.yaml must document restore.force"
python3 - "${CHART_DIR}/values.schema.json" <<'PY' || fail "values.schema.json must allow restore.force"
import json, sys
schema = json.load(open(sys.argv[1]))
props = schema["properties"]["restore"]["properties"]
assert "force" in props and props["force"]["type"] == "boolean", props
PY
skip_without_helm
render --set restore.fromObject=gs://example-alpha-backups/alpha/modules/documenso/legacy-x.sql.gz > "$work/r.yaml"
python3 - "$work/r.yaml" <<'PY' || fail "restore hook must run restore-once.sh"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
job = next(d for d in docs if d["kind"] == "Job" and d["metadata"]["name"].endswith("-restore"))
cmd = job["spec"]["template"]["spec"]["containers"][0]["command"]
assert cmd[-1].endswith("restore-once.sh"), cmd
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"].endswith("-hooks"))
assert "restore-once.sh" in cm["data"] and "restore.sh" in cm["data"]
PY

# Precheck parsing robustness.
header=$'--\n-- PostgreSQL database dump\n--\n'
footer=$'--\n-- PostgreSQL database dump complete\n--\n'
quoted="${header}"$'CREATE TABLE public."it\'s" (id int);\nCOMMENT ON TABLE public."it\'s" IS \'hello\nCOMMIT;\';\n'"${footer}"
printf '%s' "$quoted" | gzip > "$work/quoted.sql.gz"
RESTORE_OBJECT="file://$work/quoted.sql.gz" bash "$work/hooks/restore.sh" > "$work/out" 2>&1 || { cat "$work/out"; fail "quoted identifier dump must restore"; }
for sql in 'commit;' 'END;' 'END TRANSACTION;' '/* c */ COMMIT;' 'SELECT 1; COMMIT;'; do
  printf '%s' "${header}${sql}"$'\n'"${footer}" | gzip > "$work/bad.sql.gz"
  : > "$PSQL_LOG"
  ! RESTORE_OBJECT="file://$work/bad.sql.gz" bash "$work/hooks/restore.sh" > "$work/out" 2>&1 || fail "dump must be refused: $sql"
  grep -q 'transaction control' "$work/out" || fail "refusal must name the precheck: $(cat "$work/out")"
  if db_touched; then fail "refused dump touched the database: $sql"; fi
done
printf '%s' "${header}"$'\\echo hi\n'"${footer}" | gzip > "$work/meta.sql.gz"
: > "$PSQL_LOG"
! RESTORE_OBJECT="file://$work/meta.sql.gz" bash "$work/hooks/restore.sh" > "$work/out" 2>&1 || fail "client command must be refused"
if db_touched; then fail "client command touched the database"; fi

pass
