#!/usr/bin/env bash
# A dump from another install keeps that install's local admin email (Tenant A U17b: the GKE dump's axle-admin under
# the brightwire.ai hostname): the restore Job gets this install's admin email and username, ships post-restore.sh,
# and the script re-keys the row by username through psql variables (no value spliced into the SQL text).
source "$(dirname "$0")/lib.sh"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin"
cat > "$tmp/bin/psql" <<'PSQL'
#!/usr/bin/env bash
printf '%s\n' "$@" > "$PSQL_ARGS"; cat > "$PSQL_SQL"; [ -n "${PSQL_ROWS:-}" ] && printf '%s\n' $PSQL_ROWS; exit 0
PSQL
chmod +x "$tmp/bin/psql"
run_post() { env PATH="$tmp/bin:$PATH" PSQL_ARGS="$tmp/args" PSQL_SQL="$tmp/sql" "$@" bash "${CHART_DIR}/files/post-restore.sh" 2>&1; }
out=$(run_post PSQL_ROWS=7 PLANKA_ADMIN_EMAIL=Axle-Admin@boards.example.test PLANKA_ADMIN_USERNAME=axle-admin)
grep -q 're-keyed to axle-admin@boards.example.test' <<<"$out" || fail "post-restore did not report the re-key: $out"
grep -qx 'email=axle-admin@boards.example.test' "$tmp/args" || fail "email not passed as a lower-cased psql variable"
grep -qx 'username=axle-admin' "$tmp/args" || fail "username not passed as a psql variable"
grep -q "WHERE username = :'username' AND email <> :'email'" "$tmp/sql" || fail "update does not match by username"
grep -q 'NOT EXISTS (SELECT 1 FROM user_account WHERE email' "$tmp/sql" || fail "update does not skip an email another row holds"
! grep -q 'example.test' "$tmp/sql" || fail "a value was spliced into the SQL text"
out=$(run_post PLANKA_ADMIN_EMAIL=axle-admin@boards.example.test PLANKA_ADMIN_USERNAME=axle-admin)
grep -q 'unchanged' <<<"$out" || fail "no-op not reported: $out"
grep -q 'post-restore.sh' "${CHART_DIR}/files/restore.sh" || fail "restore.sh does not run post-restore.sh"
skip_without_helm
render --set restore.fromObject=gs://b/planka.sql.gz > "$tmp/r.yaml"
python3 - "$tmp/r.yaml" <<'PY' || fail "restore Job env / scripts ConfigMap"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
job = next(d for d in docs if d["kind"] == "Job" and d["metadata"]["name"].endswith("-restore"))
env = {e["name"]: e.get("value") for e in job["spec"]["template"]["spec"]["containers"][0]["env"]}
dep = next(d for d in docs if d["kind"] == "Deployment")
denv = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["PLANKA_ADMIN_EMAIL"] == denv["DEFAULT_ADMIN_EMAIL"], (env.get("PLANKA_ADMIN_EMAIL"), denv["DEFAULT_ADMIN_EMAIL"])
assert env["PLANKA_ADMIN_USERNAME"] == denv["DEFAULT_ADMIN_USERNAME"]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"].endswith("-hooks"))
assert "post-restore.sh" in cm["data"] and "re-key" in cm["data"]["post-restore.sh"]
PY
pass
