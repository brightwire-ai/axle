#!/usr/bin/env bash
# Database host and TLS (plan unit A5). chat.database.host takes a hostname (Flexible Server FQDN) as well as the
# Cloud SQL IP; the chat egress then comes from chat.database.cidrs (the delegated subnet) instead of <host>/32.
# On cloud.provider=azure the chat DSN, the chat data hooks and the Control API verify the server certificate
# (verify-full) against CA bundles rendered into ConfigMaps; without a bundle the render fails. The gcp render
# keeps <ip>/32, sslmode=require and no CA.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
printf -- '-----BEGIN CERTIFICATE-----\nMIIBsampleNotARealCertificate\n-----END CERTIFICATE-----\n' > "$tmp/ca.pem"
FQDN=psql-ax1-platform-0a1b2c3d.postgres.database.azure.com
chat=(--set chat.enabled=true --set chat.restore.fromObject=gs://example-bucket/chat.sql.gz --set chat.hooks.serviceAccountName=gateway
  --set chat.hooks.image=registry.example.com/axle/module-tools@sha256:1111111111111111111111111111111111111111111111111111111111111111
  --set chat.authLink.enabled=true --set 'chat.authLink.users.admin@example\.com=00000000-0000-0000-0000-000000000001'
  --set controlApi.enabled=true --set 'controlApi.tenants[0].slug=alpha'
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111)
azure=(--set cloud.provider=azure --set cloud.azure.platformVaultUrl=https://kv-ax1-platform.vault.azure.net
  --set cloud.azure.tenantId=00000000-0000-0000-0000-000000000000 --set cloud.azure.keyVaultPrefix=ax1
  --set cloud.azure.externalSecretsClientId=22222222-2222-2222-2222-222222222222 --set cloud.azure.controlApiClientId=33333333-3333-3333-3333-333333333333
  --set cloud.azure.clientIds.llmProxy=44444444-4444-4444-4444-444444444444
  --set chat.database.host="$FQDN" --set 'chat.database.cidrs={10.40.16.0/24}' --set controlApi.db.host="$FQDN")

# gcp: IP host, /32 egress, sslmode=require, no CA anywhere.
render "${chat[@]}" --set chat.database.host=10.0.0.5 --set controlApi.db.host=10.0.0.5 \
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com > "$tmp/gcp.yaml"
assert_eq "$(grep -c 'cidr: 10.0.0.5/32' "$tmp/gcp.yaml")" 2 "chat server and hooks egress to <ip>/32"
assert_grep '10.0.0.5:5432/mattermost\?sslmode=require&connect_timeout=10"' "$tmp/gcp.yaml" "gcp DSN"
assert_not_grep 'sslrootcert|PGSSLROOTCERT|DB_SSL_CA|db-ca' "$tmp/gcp.yaml" "gcp render carries no CA"

# A hostname needs explicit CIDRs (no /32 of a name).
if render "${chat[@]}" --set chat.database.host=$FQDN --set controlApi.db.host=10.0.0.5 >/dev/null 2>"$tmp/err"; then fail "hostname without chat.database.cidrs must not render"; fi
grep -q "chat.database.cidrs is required when chat.database.host is a hostname" "$tmp/err" || fail "missing cidrs must be named: $(cat "$tmp/err")"
if render "${chat[@]}" --set 'chat.database.host=bad host' --set controlApi.db.host=10.0.0.5 >/dev/null 2>&1; then fail "schema must reject a malformed host"; fi

# azure without bundles: verify-full refuses to render.
if render "${chat[@]}" "${azure[@]}" --set-file controlApi.db.sslCa="$tmp/ca.pem" >/dev/null 2>"$tmp/err"; then fail "azure chat without sslCa must not render"; fi
grep -q "chat.database.sslMode verify-full needs chat.database.sslCa" "$tmp/err" || fail "missing chat CA must be named: $(cat "$tmp/err")"
if render "${chat[@]}" "${azure[@]}" --set-file chat.database.sslCa="$tmp/ca.pem" >/dev/null 2>"$tmp/err"; then fail "azure Control API without sslCa must not render"; fi
grep -q "controlApi.db.sslCa is required on azure" "$tmp/err" || fail "missing Control API CA must be named: $(cat "$tmp/err")"

render "${chat[@]}" "${azure[@]}" --set-file chat.database.sslCa="$tmp/ca.pem" --set-file controlApi.db.sslCa="$tmp/ca.pem" > "$tmp/azure.yaml"
python3 - "$tmp/azure.yaml" "$FQDN" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
fqdn, ca = sys.argv[2], "/etc/axle/db-ca/ca.crt"
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
# CA bundles next to their clients.
assert "BEGIN CERTIFICATE" in by[("ConfigMap", "hub-chat-db-ca")]["data"]["ca.crt"]
assert by[("ConfigMap", "hub-chat-db-ca")]["metadata"]["namespace"] == "hub"
assert "BEGIN CERTIFICATE" in by[("ConfigMap", "control-api-db-ca")]["data"]["ca.crt"]
# Chat DSN (the upstream server mounts hub-chat-db-ca at /etc/axle/db-ca from fleet values).
dsn = by[("ExternalSecret", "hub-chat-db")]["spec"]["target"]["template"]["data"]["MM_CONFIG"]
assert dsn.endswith(f"@{fqdn}:5432/mattermost?sslmode=verify-full&connect_timeout=10&sslrootcert={ca}"), dsn
# Chat egress: the subnet, never a /32 of the name.
cidrs = [b["ipBlock"]["cidr"] for d in docs if d["kind"] == "NetworkPolicy" for r in d["spec"].get("egress", []) for b in r.get("to", []) if "ipBlock" in b]
assert cidrs.count("10.40.16.0/24") == 2, cidrs
assert not any(fqdn in c for c in cidrs)
# Chat hooks: libpq verify-full with the mounted bundle.
hooks = [d for d in docs if d["kind"] == "Job" and d["metadata"].get("labels", {}).get("axle.dev/component") == "chat-hook"]
assert len(hooks) == 2, [d["metadata"]["name"] for d in hooks]
for j in hooks:
    p = j["spec"]["template"]["spec"]; c = p["containers"][0]
    env = {e["name"]: e.get("value") for e in c["env"]}
    assert env["PGHOST"] == fqdn and env["PGSSLMODE"] == "verify-full" and env["PGSSLROOTCERT"] == ca, env
    assert {"name": "db-ca", "mountPath": "/etc/axle/db-ca", "readOnly": True} in c["volumeMounts"]
    assert {"name": "db-ca", "configMap": {"name": "hub-chat-db-ca", "items": [{"key": "ca.crt", "path": "ca.crt"}]}} in p["volumes"]
# Control API: DB_SSL_CA turns the pool to verified TLS.
dep = by[("Deployment", "control-api")]["spec"]["template"]["spec"]
c = next(c for c in dep["containers"] if c["name"] == "control-api")
env = {e["name"]: e.get("value") for e in c["env"]}
assert env["DB_HOST"] == fqdn and env["DB_SSL_CA"] == ca, env
assert {"name": "db-ca", "mountPath": "/etc/axle/db-ca", "readOnly": True} in c["volumeMounts"]
assert {"name": "db-ca", "configMap": {"name": "control-api-db-ca"}} in dep["volumes"]
print("azure database TLS render ok")
PY
pass
