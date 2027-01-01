#!/usr/bin/env bash
# rag-api backup writes a .sha256 sidecar; restore validates before touching the database;
# a second restore of the same object is a no-op.
source "$(dirname "$0")/lib.sh"
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin" "$work/hooks" "$work/store" "$work/tmp"
cp "${MODULE_DIR}/migrations/backup.sh" "$work/hooks/backup.sh"
cp "${MODULE_DIR}/migrations/restore.sh" "$work/hooks/restore.sh"
if [ -f "${MODULE_DIR}/migrations/restore-once.sh" ]; then
  cp "${MODULE_DIR}/migrations/restore-once.sh" "$work/hooks/restore-once.sh"
fi
cat > "$work/hooks/axle-objects.sh" <<'EOF'
axle_objects() {
  case "$1" in
    get) [ -f "$FAKE_STORE/${2##*/}" ] || { echo "objects: 404" >&2; return 1; }; cp "$FAKE_STORE/${2##*/}" "$3" ;;
    stat) [ -f "$FAKE_STORE/${2##*/}" ] && echo 7 || true ;;
    put) cp "$3" "$FAKE_STORE/${2##*/}"; echo "$2 $4" >> "$FAKE_STORE/puts.log"; echo 42 ;;
  esac
}
axle_objects_join() { printf '%s/%s' "${1%/}" "$2"; }
EOF
cat > "$work/bin/psql" <<'EOF'
#!/usr/bin/env bash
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
  cat | sed 's/^/STDIN /' >> "$PSQL_LOG"
fi
if printf '%s\n' "$*" | grep -q -- "-v k="; then
  [ -f "$MARKER_FILE" ] && cat "$MARKER_FILE"
  exit 0
fi
if printf '%s\n' "$*" | grep -q 'information_schema.tables'; then echo 4; exit 0; fi
exit 0
EOF
cat > "$work/bin/pg_dump" <<'EOF'
#!/usr/bin/env bash
printf -- '--\n-- PostgreSQL database dump\n--\nCREATE TABLE public.a (id int);\n--\n-- PostgreSQL database dump complete\n--\n'
EOF
chmod +x "$work/bin/psql" "$work/bin/pg_dump"
export PATH="$work/bin:$PATH" PSQL_LOG="$work/psql.log" MARKER_FILE="$work/marker" FAKE_STORE="$work/store" TMPDIR="$work/tmp"
export PGHOST=db PGPORT=5432 PGDATABASE=alpha_rag PGUSER=rag PGPASSWORD=x
export BACKUP_BUCKET=gs://bucket BACKUP_PREFIX=alpha/modules/rag-api MODULE_VERSION=0.0.0-dev

bash "$work/hooks/backup.sh" > "$work/out" 2>&1 || { cat "$work/out"; fail "backup failed"; }
result=$(tail -n1 "$work/out")
obj=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["object"])' "$result")
name=${obj##*/}
[ -f "$work/store/$name.sha256" ] || fail "backup did not write $name.sha256"
grep -q "${obj}.sha256 text/plain" "$work/store/puts.log" || fail "sidecar was not uploaded: $(cat "$work/store/puts.log")"
want=$(awk '{print $1; exit}' "$work/store/$name.sha256")
have=$(sha256sum "$work/store/$name" | cut -d' ' -f1)
[ "$want" = "$have" ] || fail "sidecar checksum mismatch"

plain=$'--\n-- PostgreSQL database dump\n--\nCREATE TABLE public.a (id int);\n--\n-- PostgreSQL database dump complete\n--\n'
put_dump() {
  local name=$1 body=$2 wrong=${3:-}
  printf '%s' "$body" | gzip > "$work/store/$name"
  if [ -n "$wrong" ]; then
    printf '%s  %s\n' "$(printf 'other' | sha256sum | cut -d' ' -f1)" "$name" > "$work/store/$name.sha256"
  else
    printf '%s  %s\n' "$(sha256sum "$work/store/$name" | cut -d' ' -f1)" "$name" > "$work/store/$name.sha256"
  fi
}
db_touched() { grep -qE 'DROP |deptype|STDIN CREATE' "$PSQL_LOG"; }

put_dump trunc.sql.gz $'--\n-- PostgreSQL database dump\n--\nCREATE TABLE public.a (id int);\n'
: > "$PSQL_LOG"
! RESTORE_OBJECT="gs://bucket/trunc.sql.gz" bash "$work/hooks/restore.sh" > "$work/out" 2>&1 || fail "truncated dump must fail"
db_touched && fail "truncated dump touched the database: $(cat "$PSQL_LOG")"

put_dump notes.sql.gz $'not a dump\n'
: > "$PSQL_LOG"
! RESTORE_OBJECT="gs://bucket/notes.sql.gz" bash "$work/hooks/restore.sh" > "$work/out" 2>&1 || fail "non-dump gzip must fail"
db_touched && fail "non-dump gzip touched the database: $(cat "$PSQL_LOG")"

put_dump badsum.sql.gz "$plain" wrong
: > "$PSQL_LOG"
! RESTORE_OBJECT="gs://bucket/badsum.sql.gz" bash "$work/hooks/restore.sh" > "$work/out" 2>&1 || fail "checksum mismatch must fail"
db_touched && fail "checksum mismatch touched the database: $(cat "$PSQL_LOG")"

[ -f "$work/hooks/restore-once.sh" ] || fail "restore-once.sh is missing"
put_dump once.sql.gz "$plain"
: > "$PSQL_LOG"; rm -f "$MARKER_FILE"
RESTORE_OBJECT="gs://bucket/once.sql.gz" bash "$work/hooks/restore-once.sh" > "$work/out" 2>&1 || { cat "$work/out"; fail "first restore-once failed"; }
printf '%s\n' "gs://bucket/once.sql.gz" > "$MARKER_FILE"
: > "$PSQL_LOG"
RESTORE_OBJECT="gs://bucket/once.sql.gz" bash "$work/hooks/restore-once.sh" > "$work/out" 2>&1 || { cat "$work/out"; fail "second restore-once failed"; }
grep -q 'restore complete' "$work/out" && fail "second sync restored again: $(cat "$work/out")"
db_touched && fail "second sync touched the database: $(cat "$PSQL_LOG")"

grep -q 'force:' "${CHART_DIR}/values.yaml" || fail "values.yaml must document restore.force"
skip_without_helm
render --set restore.fromObject=gs://example-alpha-backups/alpha/modules/rag-api/x.sql.gz > "$work/r.yaml"
python3 - "$work/r.yaml" <<'PY' || fail "restore hook must run restore-once.sh"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
job = next(d for d in docs if d["kind"] == "Job" and d["metadata"]["name"].endswith("-restore"))
cmd = job["spec"]["template"]["spec"]["containers"][0]["command"]
assert cmd[-1].endswith("restore-once.sh"), cmd
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"].endswith("-hooks"))
assert "restore-once.sh" in cm["data"] and "restore.sh" in cm["data"]
PY

# Precheck parsing: quoted text and COPY data may contain transaction words.
header=$'--\n-- PostgreSQL database dump\n--\n'
footer=$'--\n-- PostgreSQL database dump complete\n--\n'
quoted_body="${header}"$'CREATE TABLE public."it\'s" (id int);\nCOMMENT ON TABLE public."it\'s" IS \'hello\nCOMMIT;\';\nCOPY public.notes (body) FROM stdin;\nCOMMIT completed\n\\.\nCREATE FUNCTION public.f() RETURNS text LANGUAGE plpgsql AS $$\nBEGIN\n  RETURN \'COMMIT\';\nEND;\n$$;\n'"${footer}"
put_dump quoted.sql.gz "$quoted_body"
: > "$PSQL_LOG"
RESTORE_OBJECT="gs://bucket/quoted.sql.gz" bash "$work/hooks/restore.sh" > "$work/out" 2>&1 || { cat "$work/out"; fail "quoted identifiers, comments, COPY data, and function bodies must restore"; }

reject_dump() {
  local name=$1 sql=$2 needle=$3
  put_dump "$name" "${header}${sql}${footer}"
  : > "$PSQL_LOG"
  ! RESTORE_OBJECT="gs://bucket/$name" bash "$work/hooks/restore.sh" > "$work/out" 2>&1 || fail "$name must be refused"
  grep -q "$needle" "$work/out" || fail "$name refusal must name the precheck: $(cat "$work/out")"
  if db_touched; then fail "$name touched the database: $(cat "$PSQL_LOG") $(cat "$work/out")"; fi
}
reject_dump lower.sql.gz $'commit;\n' 'transaction control'
reject_dump end.sql.gz $'END;\n' 'transaction control'
reject_dump endtxn.sql.gz $'END TRANSACTION;\n' 'transaction control'
reject_dump block.sql.gz $'/* c */ COMMIT;\n' 'transaction control'
reject_dump second.sql.gz $'SELECT 1; COMMIT;\n' 'transaction control'
reject_dump crlf.sql.gz $'COPY public.notes (body) FROM stdin;\r\nnote\r\n\\.\r\nCOMMIT;\r\n' 'transaction control'
reject_dump meta.sql.gz $'\\echo hi\n' 'client command'
reject_dump midline.sql.gz $'SELECT 1; \\! true\n' 'client command'
# Guard lines from pg_dump are stripped; a matching pair must still restore.
put_dump guarded.sql.gz "${header}"$'\\restrict abc\nCREATE TABLE public.a (id int);\n\\unrestrict abc\n'"${footer}"
: > "$PSQL_LOG"
RESTORE_OBJECT="gs://bucket/guarded.sql.gz" bash "$work/hooks/restore.sh" > "$work/out" 2>&1 || { cat "$work/out"; fail "guarded dump must restore"; }
# A guarded dump with a transaction statement must keep the transaction refusal.
put_dump guarded-commit.sql.gz "${header}"$'\\restrict abc\nCOMMIT;\n\\unrestrict abc\n'"${footer}"
: > "$PSQL_LOG"
! RESTORE_OBJECT="gs://bucket/guarded-commit.sql.gz" bash "$work/hooks/restore.sh" > "$work/out" 2>&1 || fail "guarded COMMIT dump must be refused"
grep -q 'transaction control' "$work/out" || fail "guarded refusal must name transaction control: $(cat "$work/out")"
if db_touched; then fail "guarded COMMIT dump touched the database"; fi

# Custom-format dumps are scanned as the SQL pg_restore emits.
cat > "$work/bin/pg_restore" <<'EOF'
#!/usr/bin/env bash
if printf '%s\n' "$*" | grep -q -- '--list'; then echo '1; 0 TABLE public a'; exit 0; fi
out=""; prev=""
for a in "$@"; do
  if [ "$prev" = "-f" ]; then out=$a; fi
  prev=$a
done
[ -n "$out" ] && [ "$out" != "-" ] || exit 1
cat "$CUSTOM_SQL" > "$out"
EOF
chmod +x "$work/bin/pg_restore"
printf 'PGDMPcustom' | gzip > "$work/store/custom.sql.gz"
printf '%s  %s\n' "$(sha256sum "$work/store/custom.sql.gz" | cut -d' ' -f1)" custom.sql.gz > "$work/store/custom.sql.gz.sha256"
printf '%s\n' 'CREATE TABLE public.a (id int);' 'COMMIT;' > "$work/custom-bad.sql"
: > "$PSQL_LOG"
! CUSTOM_SQL="$work/custom-bad.sql" RESTORE_OBJECT="gs://bucket/custom.sql.gz" bash "$work/hooks/restore.sh" > "$work/out" 2>&1 || fail "custom dump SQL with COMMIT must be refused"
grep -q 'transaction control' "$work/out" || fail "custom refusal must name the precheck: $(cat "$work/out")"
if db_touched; then fail "custom COMMIT dump touched the database: $(cat "$PSQL_LOG")"; fi
printf '%s\n' 'CREATE TABLE public.a (id int);' "COPY public.a (id) FROM stdin;" 'COMMIT completed' '\.' > "$work/custom-ok.sql"
: > "$PSQL_LOG"
CUSTOM_SQL="$work/custom-ok.sql" RESTORE_OBJECT="gs://bucket/custom.sql.gz" bash "$work/hooks/restore.sh" > "$work/out" 2>&1 || { cat "$work/out"; fail "custom dump SQL with transaction words in COPY data must restore"; }

pass
