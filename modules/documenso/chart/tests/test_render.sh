#!/usr/bin/env bash
# Object set, lifecycle states and admission contracts for module-documenso.
source "$(dirname "$0")/lib.sh"
skip_without_helm
"${HELM}" lint "${CHART_DIR}" -f "${MODULE_DIR}/chart/tests/values-sample.yaml" >/dev/null || fail "helm lint failed"
out=$(mktemp); render > "$out"
assert_eq "$(count_kind Deployment < "$out")" 1 "documenso Deployment"
assert_eq "$(count_kind Job < "$out")" 2 "backup and verify hooks (migrations run in the start script, migrate.md)"
assert_eq "$(count_kind ExternalSecret < "$out")" 4 "db, secrets, signing, oidc hand-off"
assert_eq "$(count_kind SecretStore < "$out")" 1 "hub hand-off store"
assert_eq "$(count_kind HTTPRoute < "$out")" 1 "route"
assert_eq "$(count_kind HealthCheckPolicy < "$out")" 1 "health check"
assert_eq "$(count_kind GCPBackendPolicy < "$out")" 1 "backend timeout for uploads and sealing"
assert_eq "$(count_kind NetworkPolicy < "$out")" 3 "ingress, egress, hooks egress"
assert_eq "$(count_kind PersistentVolumeClaim < "$out")" 0 "stateless: database and bucket only"
assert_not_grep 'argocd.argoproj.io/hook: PreSync' "$out" "no PreSync hooks (first install has no identity or Secret yet)"
assert_grep '"sign.alpha.spokes.example.com"' "$out" "default hostname prefix.tenant"
assert_grep 'key: tenant--alpha--DOCUMENSO_DB_PASSWORD' "$out" "db password remoteRef"
assert_grep 'key: tenant--alpha--DOCUMENSO_SIGNING_P12' "$out" "signing certificate remoteRef"
assert_grep 'decodingStrategy: Auto' "$out" "base64 or raw PKCS#12 both work"
assert_grep 'key: tenant--alpha--keycloak-client-documenso' "$out" "hand-off Secret name"
assert_grep 'value: "?alpha/modules/documenso"?' "$out" "backup prefix"
assert_grep 'value: "?example-alpha-backups"?' "$out" "backup bucket from sidecar.backupBucket"
assert_grep 'timeoutSec: 300' "$out" "backend timeout"
assert_not_grep 'tenant--[a-z]+--[A-Z_]+: ' "$out" "no secret-looking literal"
python3 - "$out" <<'PY' || fail "admission contracts"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
pods = [(d["kind"] + "/" + d["metadata"]["name"], d["spec"]["template"]["spec"]) for d in docs if d["kind"] in ("Deployment", "Job")]
assert pods, "no workloads"
for name, p in pods:
    assert p.get("automountServiceAccountToken") is False, name
    assert p["serviceAccountName"] == "module-documenso", name
    assert not any("projected" in v for v in p.get("volumes", [])), name
    for c in p["containers"]:
        assert "@sha256:" in c["image"], (name, c["image"])
        assert {"cpu", "memory"} <= set(c["resources"]["limits"]), (name, c["name"])
        sc = c["securityContext"]
        assert sc["runAsNonRoot"] and not sc["allowPrivilegeEscalation"] and sc["capabilities"]["drop"] == ["ALL"], (name, c["name"])
        assert sc["readOnlyRootFilesystem"] is True, (name, c["name"])
    for v in p.get("volumes", []):
        assert "persistentVolumeClaim" not in v, (name, "hook Jobs and the server mount no PVC")
dep = [d for d in docs if d["kind"] == "Deployment"][0]
spec = dep["spec"]["template"]["spec"]
assert dep["spec"]["strategy"]["type"] == "Recreate", "one migrator"
assert spec["securityContext"]["runAsUser"] == 1001 and spec["securityContext"]["fsGroup"] == 1001, spec["securityContext"]
c = spec["containers"][0]
assert c["resources"]["requests"] == {"cpu": "154m", "memory": "1Gi", "ephemeral-storage": "256Mi"}, c["resources"]
assert c["resources"]["limits"]["cpu"] == "1" and c["resources"]["limits"]["memory"] == "2Gi", c["resources"]
env = {e["name"]: e for e in c["env"]}
names = [e["name"] for e in c["env"]]
dsn = "postgresql://documenso_alpha:$(PGPASSWORD)@10.0.0.5:5432/documenso_alpha?sslmode=require"
assert env["NEXT_PRIVATE_DATABASE_URL"]["value"] == dsn and env["NEXT_PRIVATE_DIRECT_DATABASE_URL"]["value"] == dsn, env["NEXT_PRIVATE_DATABASE_URL"]
assert names.index("PGPASSWORD") < names.index("NEXT_PRIVATE_DATABASE_URL"), "$(PGPASSWORD) expansion needs the source first"
assert env["NEXT_PUBLIC_WEBAPP_URL"]["value"] == "https://sign.alpha.spokes.example.com" == env["NEXTAUTH_URL"]["value"]
assert env["NEXT_PRIVATE_INTERNAL_WEBAPP_URL"]["value"] == "http://127.0.0.1:3000"
assert env["NEXT_PRIVATE_SIGNING_TRANSPORT"]["value"] == "local"
assert env["NEXT_PRIVATE_SIGNING_LOCAL_FILE_PATH"]["value"] == "/opt/documenso/cert.p12"
assert "NEXT_PRIVATE_SIGNING_LOCAL_FILE_CONTENTS" not in env, "certificate never in env"
assert env["NEXT_PRIVATE_SIGNING_PASSPHRASE"]["valueFrom"]["secretKeyRef"] == {"name": "module-documenso-signing", "key": "passphrase"}
for k, s in {"NEXTAUTH_SECRET": "DOCUMENSO_NEXTAUTH_SECRET", "NEXT_PRIVATE_ENCRYPTION_KEY": "DOCUMENSO_ENCRYPTION_KEY",
             "NEXT_PRIVATE_ENCRYPTION_SECONDARY_KEY": "DOCUMENSO_ENCRYPTION_SECONDARY_KEY",
             "NEXT_PRIVATE_UPLOAD_ACCESS_KEY_ID": "DOCUMENSO_S3_ACCESS_KEY_ID", "NEXT_PRIVATE_UPLOAD_SECRET_ACCESS_KEY": "DOCUMENSO_S3_SECRET_ACCESS_KEY"}.items():
    assert env[k]["valueFrom"]["secretKeyRef"] == {"name": "module-documenso-secrets", "key": s}, (k, env[k])
for k, v in {"NEXT_PUBLIC_UPLOAD_TRANSPORT": "s3", "NEXT_PRIVATE_UPLOAD_BUCKET": "example-alpha-documenso", "NEXT_PRIVATE_UPLOAD_ENDPOINT": "https://storage.googleapis.com",
             "NEXT_PRIVATE_UPLOAD_REGION": "auto", "NEXT_PRIVATE_UPLOAD_FORCE_PATH_STYLE": "true", "DOCUMENSO_DISABLE_TELEMETRY": "true",
             "NEXT_PUBLIC_DISABLE_EMAIL_PASSWORD_SIGNUP": "true", "NEXT_PUBLIC_DISABLE_OIDC_SIGNUP": "false",
             "NEXT_PRIVATE_OIDC_WELL_KNOWN": "https://auth.example.com/realms/client-alpha/.well-known/openid-configuration",
             "NEXT_PRIVATE_OIDC_CLIENT_ID": "documenso", "HOME": "/tmp"}.items():
    assert env[k]["value"] == v, (k, env[k])
assert env["NEXT_PRIVATE_OIDC_CLIENT_SECRET"]["valueFrom"]["secretKeyRef"] == {"name": "module-documenso-oidc", "key": "clientSecret"}
assert not any(n.startswith("NEXT_PRIVATE_SMTP_") for n in names), "no SMTP while mail is off"
mounts = {m["name"]: m for m in c["volumeMounts"]}
assert mounts["signing"]["mountPath"] == "/opt/documenso" and mounts["signing"]["readOnly"] is True
vol = [v for v in spec["volumes"] if v["name"] == "signing"][0]["secret"]
assert vol["secretName"] == "module-documenso-signing" and vol["items"] == [{"key": "cert.p12", "path": "cert.p12"}], vol
assert c["startupProbe"]["httpGet"]["path"] == "/api/health"
es = {d["metadata"]["name"]: d["spec"] for d in docs if d["kind"] == "ExternalSecret"}
assert [x["remoteRef"]["key"] for x in es["module-documenso-secrets"]["data"]] == [
    "tenant--alpha--DOCUMENSO_NEXTAUTH_SECRET", "tenant--alpha--DOCUMENSO_ENCRYPTION_KEY", "tenant--alpha--DOCUMENSO_ENCRYPTION_SECONDARY_KEY",
    "tenant--alpha--DOCUMENSO_S3_ACCESS_KEY_ID", "tenant--alpha--DOCUMENSO_S3_SECRET_ACCESS_KEY"]
sig = {x["secretKey"]: x["remoteRef"] for x in es["module-documenso-signing"]["data"]}
assert sig["cert.p12"] == {"key": "tenant--alpha--DOCUMENSO_SIGNING_P12", "decodingStrategy": "Auto"}, sig
assert sig["passphrase"] == {"key": "tenant--alpha--DOCUMENSO_SIGNING_PASSPHRASE"}, sig
# Egress: Google APIs (uploads), Keycloak; no mail rule while mail is off; never 0.0.0.0/0.
nps = {d["metadata"]["name"]: d["spec"] for d in docs if d["kind"] == "NetworkPolicy"}
eg = nps["module-documenso-egress"]["egress"]
cidrs = [b["ipBlock"]["cidr"] for r in eg for b in r["to"]]
assert cidrs == ["199.36.153.4/30", "198.51.100.7/32"], cidrs
assert not any(p["port"] == 587 for r in eg for p in r["ports"]), "no relay rule while mail is off"
assert not any("0.0.0.0/0" in str(d) for d in docs), "no open egress"
verify = [d for d in docs if d["kind"] == "Job" and d["metadata"]["labels"]["axle.dev/hook"] == "verify"][0]
venv = {e["name"]: e for e in verify["spec"]["template"]["spec"]["containers"][0]["env"]}
assert venv["APP_URL"]["value"] == "http://documenso.spoke-alpha.svc.cluster.local:3000"
assert venv["PUBLIC_URL"]["value"] == "https://sign.alpha.spokes.example.com"
assert venv["OIDC_ISSUER"]["value"] == "https://auth.example.com/realms/client-alpha" and venv["OIDC_REDIRECT_PATH"]["value"] == "/api/auth/callback/oidc"
assert venv["CHECK_STORAGE"]["value"] == "true" and venv["S3_BUCKET"]["value"] == "example-alpha-documenso"
assert venv["S3_SECRET_ACCESS_KEY"]["valueFrom"]["secretKeyRef"] == {"name": "module-documenso-secrets", "key": "DOCUMENSO_S3_SECRET_ACCESS_KEY"}
jobs = {d["metadata"]["labels"]["axle.dev/hook"]: d["metadata"]["annotations"] for d in docs if d["kind"] == "Job"}
assert jobs["backup"]["argocd.argoproj.io/hook"] == "Sync" and jobs["backup"]["argocd.argoproj.io/sync-wave"] == "-3", jobs["backup"]
assert jobs["verify"]["argocd.argoproj.io/hook"] == "PostSync"
print("admission contracts ok")
PY
# Mail on: the relay values by secretKeyRef from module-documenso-mail, egress to the relay only.
render --set mail.enabled=true --set 'mail.relay.cidrs={192.0.2.10/32,192.0.2.11/32}' > "$out"
python3 - "$out" <<'PY' || fail "mail contract"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
for k, s in {"NEXT_PRIVATE_SMTP_HOST": "SMTP_HOST", "NEXT_PRIVATE_SMTP_PORT": "SMTP_PORT", "NEXT_PRIVATE_SMTP_USERNAME": "SMTP_USERNAME",
             "NEXT_PRIVATE_SMTP_PASSWORD": "SMTP_PASSWORD", "NEXT_PRIVATE_SMTP_FROM_ADDRESS": "SMTP_FROM"}.items():
    assert env[k]["valueFrom"]["secretKeyRef"] == {"name": "module-documenso-mail", "key": s}, (k, env[k])
assert env["NEXT_PRIVATE_SMTP_TRANSPORT"]["value"] == "smtp-auth" and env["NEXT_PRIVATE_SMTP_SECURE"]["value"] == "false"
assert env["NEXT_PRIVATE_SMTP_FROM_NAME"]["value"] == "Alpha Sign", env["NEXT_PRIVATE_SMTP_FROM_NAME"]
es = [d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "module-documenso-mail"][0]["spec"]
assert es["secretStoreRef"] == {"kind": "SecretStore", "name": "module-documenso-hub"}
assert {x["remoteRef"]["key"] for x in es["data"]} == {"tenant--alpha--mail"}, es["data"]
eg = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "module-documenso-egress"][0]["spec"]["egress"]
relay = [r for r in eg if r["ports"] == [{"port": 587, "protocol": "TCP"}]]
assert len(relay) == 1 and [b["ipBlock"]["cidr"] for b in relay[0]["to"]] == ["192.0.2.10/32", "192.0.2.11/32"], relay
hooks = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "module-documenso-hooks-egress"][0]["spec"]["egress"]
assert not any(p["port"] == 587 for r in hooks for p in r["ports"]), "hooks never send mail"
PY
render --set mail.enabled=true --set mail.fromKey=SMTP_FROM --set mail.fromName="Example Sign" > "$out"
assert_grep 'key: tenant--alpha--SMTP_FROM' "$out" "per-tenant from address through the tenant store"
assert_grep 'value: "Example Sign"' "$out" "from name override"
# Transport database: no bucket, no HMAC key, no Google APIs egress for the server, no storage check.
render --set uploads.transport=database --set uploads.bucket= > "$out"
assert_not_grep 'DOCUMENSO_S3_' "$out" "no HMAC key without s3"
assert_not_grep 'NEXT_PRIVATE_UPLOAD_BUCKET' "$out" "no bucket without s3"
grep -A1 'name: CHECK_STORAGE' "$out" | grep -q 'value: "false"' || fail "storage check must be off without s3"
! render --set uploads.bucket= >/dev/null 2>&1 || fail "uploads.bucket must be required with s3"
# SSO off: no hand-off objects, OIDC sign-in disabled, no Keycloak egress.
render --set sso.enabled=false > "$out"
assert_eq "$(count_kind SecretStore < "$out")" 0 "no hand-off store without SSO or mail"
assert_grep 'name: NEXT_PUBLIC_DISABLE_OIDC_SIGNIN' "$out" "OIDC sign-in off"
assert_not_grep '198.51.100.7/32' "$out" "no Keycloak egress without SSO"
# Hostname override (the fleet sets <slug>-sign.<zone>).
render --set module.hostname=alpha-sign.example.com > "$out"
assert_grep 'value: "https://alpha-sign.example.com"' "$out" "webapp URL from module.hostname"
# Schema: unknown module keys and a non-digest image are rejected.
! render --set documenso.unknownKey=1 >/dev/null 2>&1 || fail "values.schema.json must reject unknown documenso keys"
! render --set image=docker.io/documenso/documenso:v2.22.0 >/dev/null 2>&1 || fail "image must be digest-pinned"
! render --set documenso.replicas=2 >/dev/null 2>&1 || fail "one replica (single migrator)"
# Disabled: replicas 0, no hooks, no route, secrets kept.
render --set module.enabled=false > "$out"
assert_grep 'replicas: 0' "$out" "disabled scales to zero"
assert_eq "$(count_kind Job < "$out")" 0 "no hooks while disabled"
assert_eq "$(count_kind HTTPRoute < "$out")" 0 "no route while disabled"
assert_eq "$(count_kind ExternalSecret < "$out")" 4 "secrets kept"
# Uninstall guard.
! render --set module.state=uninstall >/dev/null 2>&1 || fail "uninstall without retainDataUntil must fail"
render --set module.state=uninstall --set module.retainDataUntil=2027-01-31 > "$out"
assert_eq "$(count_kind Deployment < "$out")" 0 "no workload after uninstall"
assert_eq "$(count_kind ExternalSecret < "$out")" 3 "tenant ExternalSecrets retained (hand-off removed)"
assert_grep 'retainDataUntil: "2027-01-31"' "$out" "retention marker"
assert_grep 'uploadsBucket: "example-alpha-documenso"' "$out" "retention marker names the bucket"
# Drill switch and restore hook.
render --set verify.forceFail=true > "$out"
grep -A1 'name: VERIFY_FORCE_FAIL' "$out" | grep -q 'value: "true"' || fail "forceFail not propagated"
render --set restore.fromObject=gs://example-alpha-backups/alpha/modules/documenso/legacy-x.sql.gz > "$out"
assert_eq "$(count_kind Job < "$out")" 3 "restore hook rendered"
assert_grep 'argocd.argoproj.io/sync-wave: "-2"' "$out" "restore before rollout"
python3 - "$out" <<'PY2' || fail "restore stamp must not displace the pod selector labels"
import sys, yaml
dep = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment"][0]
meta = dep["spec"]["template"]["metadata"]
assert set(dep["spec"]["selector"]["matchLabels"].items()) <= set(meta["labels"].items())
assert list(meta["annotations"]) == ["axle.dev/restore-object"], meta["annotations"]
PY2
! render --set restore.fromObject=file:///tmp/x.sql.gz >/dev/null 2>&1 || fail "file:// restore objects are for local dry runs only"
# Regulated profile schedules onto the sandboxed pool.
render --set tenant.profile=regulated > "$out"; assert_grep 'runtimeClassName: gvisor' "$out" "gvisor"
# Missing database host fails loudly.
! render --set database.host= >/dev/null 2>&1 || fail "database.host must be required"
# Spoke values.yaml is loaded unchanged: spoke-chart keys under profiles.<p>.resources must not reach the containers.
render --set profiles.standard.resources.gateway.requests.memory=2Gi > "$out"
assert_not_grep '^\s*gateway:\s*$' "$out" "profile resources copied wholesale"
rm -f "$out"
pass
