#!/usr/bin/env bash
# Database TLS on azure (plan unit A5): with cloud.provider=azure, a Flexible Server FQDN and database.sslCa,
# every database client of module-documenso verifies the server certificate against the CA bundle in ConfigMap
# module-documenso-db-ca, mounted at /etc/axle/db-ca (Prisma knows only require: the CA file (sslcert) and sslaccept=strict carry the verification). Without the CA the render fails; the default (gcp)
# render carries none of it.
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
printf -- '-----BEGIN CERTIFICATE-----\nMIIBsampleNotARealCertificate\n-----END CERTIFICATE-----\n' > "$tmp/ca.pem"
az=(--set cloud.provider=azure --set tenant.azure.clientId=11111111-1111-1111-1111-111111111111
    --set secrets.azure.tenantId=00000000-0000-0000-0000-000000000000
    --set database.host=psql-ax1-platform-0a1b2c3d.postgres.database.azure.com --set 'network.database.cidrs={10.40.16.0/24}')

render > "$tmp/gcp.yaml"
assert_not_grep 'PGSSLROOTCERT|NODE_EXTRA_CA_CERTS|sslrootcert|db-ca' "$tmp/gcp.yaml" "gcp render carries no CA"
if render "${az[@]}" >/dev/null 2>"$tmp/err"; then fail "azure without database.sslCa must not render"; fi
grep -q "needs database.sslCa" "$tmp/err" || fail "missing CA must name database.sslCa: $(cat "$tmp/err")"
render "${az[@]}" --set-file database.sslCa="$tmp/ca.pem" > "$tmp/azure.yaml"
# shellcheck disable=SC2016  # dollar is literal here, or it expands in another program
python3 - "$tmp/azure.yaml" 'documenso' '{"documenso":{"NEXT_PRIVATE_DATABASE_URL":"postgresql://documenso_alpha:$(PGPASSWORD)@psql-ax1-platform-0a1b2c3d.postgres.database.azure.com:5432/documenso_alpha?sslmode=require&sslcert=/etc/axle/db-ca/ca.crt&sslaccept=strict","NEXT_PRIVATE_DIRECT_DATABASE_URL":"postgresql://documenso_alpha:$(PGPASSWORD)@psql-ax1-platform-0a1b2c3d.postgres.database.azure.com:5432/documenso_alpha?sslmode=require&sslcert=/etc/axle/db-ca/ca.crt&sslaccept=strict","NODE_EXTRA_CA_CERTS":"/etc/axle/db-ca/ca.crt"}}' <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
module, expect = sys.argv[2], json.loads(sys.argv[3])
ca = "/etc/axle/db-ca/ca.crt"
cms = [d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == f"module-{module}-db-ca"]
assert cms and "BEGIN CERTIFICATE" in cms[0]["data"]["ca.crt"], "CA ConfigMap"
def templates(d):
    if d["kind"] in ("Deployment", "Job", "StatefulSet"): return [d["spec"]["template"]]
    if d["kind"] == "CronJob": return [d["spec"]["jobTemplate"]["spec"]["template"]]
    return []
clients, seen = 0, {}
for d in docs:
    for t in templates(d):
        vols = {v["name"]: v for v in t["spec"].get("volumes", [])}
        for c in t["spec"].get("containers", []) + t["spec"].get("initContainers", []):
            env = {e["name"]: e.get("value") for e in c.get("env", [])}
            where = f'{d["kind"]}/{d["metadata"]["name"]}/{c["name"]}'
            if "PGSSLMODE" in env:
                clients += 1
                assert env["PGSSLMODE"] == "verify-full", (where, env["PGSSLMODE"])
                assert env.get("PGSSLROOTCERT") == ca, (where, "PGSSLROOTCERT")
            if any(env.get(k) == ca for k in ("PGSSLROOTCERT", "NODE_EXTRA_CA_CERTS")):
                mounts = {m["mountPath"]: m["name"] for m in c.get("volumeMounts", [])}
                assert mounts.get("/etc/axle/db-ca") == "db-ca", (where, "CA not mounted")
                assert vols["db-ca"]["configMap"]["name"] == f"module-{module}-db-ca", where
            if c["name"] in expect:
                for k, v in expect[c["name"]].items():
                    assert env.get(k) == v, (where, k, env.get(k), v)
                seen[c["name"]] = True
assert clients >= 2, ("server and hooks", clients)
assert set(seen) == set(expect), ("expected containers", set(expect) - set(seen))
print(f"azure: {clients} database clients verify-full against the CA")
PY
pass
