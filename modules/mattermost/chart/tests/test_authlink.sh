#!/usr/bin/env bash
# migrations/authlink.sh against a stub psql: inputs reach SQL only as psql variables (no interpolation,
# quoting is psql's :'var'), malformed mappings and sub collisions fail the hook, missing accounts are
# skipped, and the UPDATE is idempotent (openid accepted as a source, no-op guard). With
# AUTHLINK_TEST_DSN=postgres://... the same script runs against a real database twice (second run: 0 rows).
source "$(dirname "$0")/lib.sh"
SCRIPT="${MODULE_DIR}/migrations/authlink.sh"
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir -p "$work/bin"
# Stub psql: logs argv and the -c SQL; answers by SQL shape from a small state file. `state` lines:
# <email-lower>|<authservice>|<authdata>|<pw>  ; the update marks rows linked.
cat > "$work/bin/psql" <<'STUB'
#!/usr/bin/env bash
declare -A v
while [ $# -gt 0 ]; do case "$1" in -v) v[${2%%=*}]=${2#*=}; shift 2 ;; -c) echo "stub: -c is not variable-interpolating; SQL must arrive on stdin" >&2; exit 4 ;; *) shift ;; esac; done
sql=$(cat)
printf '%s\n' "$sql" >> "$STUB_LOG"
for k in "${!v[@]}"; do printf 'VAR %s=%s\n' "$k" "${v[$k]}" >> "$STUB_LOG"; done
email=$(tr 'A-Z' 'a-z' <<<"${v[email]-}")
case "$sql" in
  *information_schema.columns*) echo "authdata,authservice,email,emailverified,failedattempts,password,updateat" ;;
  *pg_constraint*) echo 1 ;;
  *"authdata = :'sub' and lower(email) <> lower(:'email')"*) grep -v "^$email|" "$STUB_STATE" | grep -c "|${v[sub]}|" || true ;;
  *"from users where lower(email) = lower(:'email')"*)
    row=$(grep "^$email|" "$STUB_STATE" || true); [ -n "$row" ] || exit 0
    IFS='|' read -r _ svc ad pw <<<"$row"
    echo "$svc|$([ -z "$ad" ] && echo - || echo set)|$([ -z "$pw" ] && echo nopw || echo pw)|active" ;;
  *"update users set authservice = 'openid'"*)
    row=$(grep "^$email|" "$STUB_STATE" || true); [ -n "$row" ] || exit 0
    IFS='|' read -r _ svc ad pw <<<"$row"
    IFS=',' read -ra from <<<"${v[from]}"; ok=0; for f in "${from[@]}" openid; do [ "$svc" = "$f" ] && ok=1; done
    [ "${v[from]}" = "" ] && [ "$svc" = "" ] && ok=1
    [ $ok = 1 ] || exit 0
    if [ "$svc" = openid ] && [ "$ad" = "${v[sub]}" ] && [ -z "$pw" ]; then exit 0; fi
    sed -i "s/^$email|.*/$email|openid|${v[sub]}|/" "$STUB_STATE"; echo 1 ;;
  *) echo "stub: unknown SQL: $sql" >&2; exit 3 ;;
esac
STUB
chmod +x "$work/bin/psql"
run() { # run <state-file> <users.json> [FROM]  -> rc; log in $work/out
  : > "$work/log"
  STUB_LOG="$work/log" STUB_STATE="$1" PATH="$work/bin:$PATH" PGHOST=h PGPORT=5432 PGDATABASE=d PGUSER=u PGPASSWORD=p \
    AUTHLINK_FILE="$2" AUTHLINK_FROM_SERVICES="${3-,gitlab}" bash "$SCRIPT" > "$work/out" 2>&1; echo $?
}
# 1. happy path + idempotency (second run changes nothing, reports "already linked")
# shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
printf 'casey@example.com||\\$2a\\$10\\$hash|hashed\nold@example.com|gitlab|legacy-sub|\nldap@example.com|ldap|x|\n' > "$work/state"
cat > "$work/users.json" <<'J'
{"Casey@Example.com": "11111111-2222-3333-4444-555555555555", "old@example.com": "22222222-2222-3333-4444-555555555555", "nobody@example.com": "33333333-2222-3333-4444-555555555555", "ldap@example.com": "44444444-2222-3333-4444-555555555555"}
J
assert_eq "$(run "$work/state" "$work/users.json")" 0 "happy path exits 0: $(cat "$work/out")"
assert_grep 'Casey@Example.com: linked \(was authservice=.., .*\) -> openid, rows updated: 1' "$work/out" "e-mail/password account linked"
assert_grep 'old@example.com: linked \(was authservice=.gitlab.' "$work/out" "legacy gitlab account linked"
assert_grep 'WARN: nobody@example.com: no account' "$work/out" "missing account skipped"
assert_grep "WARN: ldap@example.com: authservice='ldap' is not in AUTHLINK_FROM_SERVICES" "$work/out" "ldap untouched"
assert_grep 'done: linked=2 already=0 skipped=2 errors=0' "$work/out" "summary"
grep -q '^casey@example.com|openid|11111111-2222-3333-4444-555555555555|$' "$work/state" || fail "state not updated: $(cat "$work/state")"
assert_eq "$(run "$work/state" "$work/users.json")" 0 "second run exits 0"
assert_grep 'Casey@Example.com: already linked to that sub \(rows updated: 0\)' "$work/out" "idempotent"
assert_grep 'done: linked=0 already=2 skipped=2 errors=0' "$work/out" "second-run summary"
# 2. quoting: values travel as -v variables; the SQL text never contains them; :'var' literal quoting is used.
! grep -qF '11111111-2222-3333-4444-555555555555' <(grep -v '^VAR ' "$work/log") || fail "sub interpolated into SQL text"
! grep -qiF 'casey@example.com' <(grep -v '^VAR ' "$work/log") || fail "e-mail interpolated into SQL text"
assert_grep "^VAR sub=11111111-2222-3333-4444-555555555555$" "$work/log" "sub passed as psql variable"
assert_grep "lower\(email\) = lower\(:'email'\)" "$work/log" "psql :'var' quoting for the e-mail"
assert_grep "authdata = :'sub'" "$work/log" "psql :'var' quoting for the sub"
assert_grep "any\(string_to_array\(:'from', ','\)\)" "$work/log" "sources as a variable"
assert_grep "coalesce\(authservice,''\) <> 'openid' or authdata is distinct from :'sub' or coalesce\(password,''\) <> ''" "$work/log" "no-op guard in the UPDATE"
assert_grep "set authservice = 'openid', authdata = :'sub', password = '', failedattempts = 0, emailverified = true" "$work/log" "target state"
! grep -qE "mfaactive|mfasecret" "$work/log" || fail "MFA columns must not be touched"
# 3. hostile input: SQL-shaped e-mail and sub are rejected before any UPDATE; the hook fails.
printf 'a@example.com|||\n' > "$work/state"
printf '{"x'"'"'; drop table users; --@example.com": "11111111-2222-3333-4444-555555555555", "a@example.com": "1'"'"' or 1=1"}\n' > "$work/hostile.json"
assert_eq "$(run "$work/state" "$work/hostile.json")" 1 "hostile mappings fail the hook: $(cat "$work/out")"
assert_grep 'ERROR: malformed e-mail' "$work/out" "SQL in the e-mail rejected"
assert_grep 'ERROR: malformed sub for a@example.com' "$work/out" "SQL in the sub rejected"
! grep -q "update users" "$work/log" || fail "an UPDATE ran on hostile input"
grep -q '^a@example.com|||$' "$work/state" || fail "hostile run changed state"
# 4. sub already owned by another account: error, no update.
printf 'a@example.com|||\nb@example.com|openid|dup-sub-0001|\n' > "$work/state"
printf '{"a@example.com": "dup-sub-0001"}\n' > "$work/dup.json"
assert_eq "$(run "$work/state" "$work/dup.json")" 1 "authdata collision fails the hook"
assert_grep 'ERROR: a@example.com: sub is already the authdata of another account' "$work/out" "collision reported"
grep -q '^a@example.com|||$' "$work/state" || fail "collision run changed state"
# 5. empty map is a no-op success; malformed JSON fails.
printf '{}' > "$work/empty.json"; assert_eq "$(run "$work/state" "$work/empty.json")" 0 "empty map ok"
printf '[1]' > "$work/bad.json"; assert_eq "$(run "$work/state" "$work/bad.json")" 1 "non-object fails"
# 6. optional: real database (AUTHLINK_TEST_DSN); runs the real SQL twice.
if [ -n "${AUTHLINK_TEST_DSN:-}" ]; then
  export PGHOST PGPORT PGDATABASE PGUSER PGPASSWORD
  eval "$(python3 - "$AUTHLINK_TEST_DSN" <<'PY'
import sys, urllib.parse as u
p = u.urlparse(sys.argv[1]); print(f"PGHOST={p.hostname} PGPORT={p.port or 5432} PGDATABASE={p.path.lstrip('/')} PGUSER={p.username} PGPASSWORD={p.password}")
PY
)"
  psql -X -v ON_ERROR_STOP=1 -q <<'SQL'
drop table if exists users;
create table users (id varchar(26) primary key, createat bigint, updateat bigint, deleteat bigint default 0, username varchar(64), password varchar(128), authdata varchar(128), authservice varchar(32), email varchar(128), emailverified boolean, failedattempts integer, mfaactive boolean, mfasecret varchar(128), unique(authdata), unique(email), unique(username));
insert into users values ('u1',0,0,0,'casey','$2a$10$hash','', '', 'casey@example.com', false, 3, true, 'MFASECRET'),
                         ('u2',0,0,0,'old',  '', 'legacy-sub-1', 'gitlab', 'old@example.com', true, 0, false, null),
                         ('u3',0,0,0,'other','', 'taken-sub', 'openid', 'other@example.com', true, 0, false, null);
SQL
  printf '{"Casey@Example.com":"11111111-2222-3333-4444-555555555555","old@example.com":"22222222-2222-3333-4444-555555555555","x@example.com":"33333333-2222-3333-4444-555555555555"}' > "$work/real.json"
  AUTHLINK_FILE="$work/real.json" AUTHLINK_FROM_SERVICES=",gitlab" PGSSLMODE=prefer bash "$SCRIPT" > "$work/out" 2>&1 || fail "real run 1: $(cat "$work/out")"
  assert_grep 'done: linked=2 already=0 skipped=1 errors=0' "$work/out" "real run 1"
  AUTHLINK_FILE="$work/real.json" AUTHLINK_FROM_SERVICES=",gitlab" PGSSLMODE=prefer bash "$SCRIPT" > "$work/out" 2>&1 || fail "real run 2: $(cat "$work/out")"
  assert_grep 'done: linked=0 already=2 skipped=1 errors=0' "$work/out" "real run 2 idempotent"
  got=$(psql -X -qtA -c "select id||'|'||authservice||'|'||authdata||'|'||password||'|'||failedattempts||'|'||emailverified||'|'||mfaactive||'|'||coalesce(mfasecret,'') from users order by id")
  assert_eq "$got" $'u1|openid|11111111-2222-3333-4444-555555555555||0|true|true|MFASECRET\nu2|openid|22222222-2222-3333-4444-555555555555||0|true|false|\nu3|openid|taken-sub||0|true|false|' "real rows"
  printf '{"casey@example.com":"taken-sub"}' > "$work/real2.json"
  AUTHLINK_FILE="$work/real2.json" PGSSLMODE=prefer bash "$SCRIPT" > "$work/out" 2>&1 && fail "collision must fail on the real database"
  assert_grep 'sub is already the authdata of another account' "$work/out" "real collision"
  echo "real database run ok"
fi
pass
