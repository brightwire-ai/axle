#!/usr/bin/env bash
# migrations/restore.sh without a database: psql is a stub that records every statement, so the
# order (drop schema, replay with ON_ERROR_STOP, counts), the file:// source and the refusal of an
# unsanitized dump are checked on any runner. The live replay (Postgres 16, TLS, non-superuser
# module role, the legacy dump) is tools/migrate/documenso-dry-run.sh.
source "$(dirname "$0")/lib.sh"
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin" "$work/tmp"
cat > "$work/bin/psql" <<'EOF'
#!/usr/bin/env bash
# records argv and stdin; answers the count queries
{ printf 'ARGS %s\n' "$*"; [ -t 0 ] || { [ "$*" = "-v ON_ERROR_STOP=1 -q" ] && sed 's/^/STDIN /'; }; } >> "$PSQL_LOG"
case "$*" in *information_schema.tables*) echo 52 ;; *_prisma_migrations*) echo 20260622120000_x ;; *json_build_object*) echo '{"users":3}' ;; esac
EOF
chmod +x "$work/bin/psql"
export PATH="$work/bin:$PATH" PSQL_LOG="$work/psql.log" TMPDIR="$work/tmp"
export PGHOST=db PGPORT=5432 PGDATABASE=documenso_alpha PGUSER=documenso_alpha PGPASSWORD=x
printf 'CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;\nCREATE TABLE public."User" (id int);\n' | gzip > "$work/clean.sql.gz"
RESTORE_OBJECT="file://$work/clean.sql.gz" bash "${MODULE_DIR}/migrations/restore.sh" > "$work/out" 2>&1 || { cat "$work/out"; fail "restore of a clean dump failed"; }
grep -q 'restore complete; tables after: 52' "$work/out" || fail "no completion line: $(cat "$work/out")"
drop=$(grep -n 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;' "$PSQL_LOG" | head -1 | cut -d: -f1)
replay=$(grep -n '^STDIN CREATE TABLE public."User"' "$PSQL_LOG" | head -1 | cut -d: -f1)
[ -n "$drop" ] && [ -n "$replay" ] && [ "$drop" -lt "$replay" ] || fail "schema must be dropped before the replay ($(cat "$PSQL_LOG"))"
grep -q '^ARGS -v ON_ERROR_STOP=1 -q$' "$PSQL_LOG" || fail "replay must run with ON_ERROR_STOP"
[ ! -e "$work/tmp/restore.sql.gz" ] || fail "working copy must be removed"
# An unsanitized gcloud sql export is refused before anything is dropped.
: > "$PSQL_LOG"
printf '\\restrict abc\nGRANT ALL ON SCHEMA public TO cloudsqlsuperuser;\n' | gzip > "$work/raw.sql.gz"
! RESTORE_OBJECT="file://$work/raw.sql.gz" bash "${MODULE_DIR}/migrations/restore.sh" > "$work/out" 2>&1 || fail "unsanitized dump must be refused"
grep -q 'not sanitized' "$work/out" || fail "refusal must name the sanitizer"
! grep -q 'DROP SCHEMA' "$PSQL_LOG" || fail "nothing may be dropped for a refused dump"
# A Flexible Server dump (GRANT to azure_pg_admin, no \restrict guard) is refused the same way.
printf 'GRANT ALL ON SCHEMA public TO azure_pg_admin;\n' | gzip > "$work/raw-azure.sql.gz"
! RESTORE_OBJECT="file://$work/raw-azure.sql.gz" bash "${MODULE_DIR}/migrations/restore.sh" > "$work/out" 2>&1 || fail "unsanitized Flexible Server dump must be refused"
grep -q 'not sanitized' "$work/out" || fail "azure refusal must name the sanitizer"
! grep -q 'DROP SCHEMA' "$PSQL_LOG" || fail "nothing may be dropped for a refused azure dump"
# Anything but gs:// or file:// is refused.
! RESTORE_OBJECT="https://example.com/x.sql.gz" bash "${MODULE_DIR}/migrations/restore.sh" >/dev/null 2>&1 || fail "https source must be refused"
printf 'not gzip' > "$work/bad.sql.gz"
! RESTORE_OBJECT="file://$work/bad.sql.gz" bash "${MODULE_DIR}/migrations/restore.sh" >/dev/null 2>&1 || fail "non-gzip must be refused"
pass
