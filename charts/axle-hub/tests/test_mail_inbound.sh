#!/usr/bin/env bash
# mail.inbound: the standard spoke email channel receiver is off by default; enabling it renders the
# receiver Deployment/Service/HTTPRoute, the provider signing-key ExternalSecret, one optional hooks
# token ExternalSecret per tenant (tenant--<slug>--GATEWAY_HOOKS_TOKEN, the value the spoke chart syncs
# into gateway-tokens), and an edge-only ingress policy. mcp.servers.<name>.platformSecrets maps a
# platform--<component>--<KEY> entry into a server environment variable through the ClusterSecretStore.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
IMG=registry.example.com/axle/mail-inbound@sha256:0000000000000000000000000000000000000000000000000000000000000000

render > "$out"
assert_not_grep 'name: mail-inbound$' "$out" "receiver off by default"

render --set domain=axle.example.test --set mail.inbound.enabled=true --set mail.inbound.image=$IMG \
  --set 'mail.inbound.tenants[0]=alpha' --set 'mail.inbound.tenants[1]=beta' \
  --set 'mail.inbound.network.edgeCidrs[0]=130.211.0.0/22' \
  --set mail.inbound.attachments.bucketTemplate='example-project-{slug}-docs' \
  --set mail.inbound.serviceAccount.gsaEmail=mail-inbound@example-project.iam.gserviceaccount.com > "$out"
python3 - "$out" <<'PY' || fail "receiver render"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by = lambda k: [d for d in docs if d["kind"] == k]
dep = [d for d in by("Deployment") if d["metadata"]["name"] == "mail-inbound"][0]
c = dep["spec"]["template"]["spec"]["containers"][0]
env = {e["name"]: e.get("value") for e in c["env"]}
assert env["MAIL_DOMAIN_SUFFIX"] == "axle.example.test", env
assert env["MAILGUN_SIGNING_KEY_FILE"] == "/etc/mail-inbound/signing/signing-key"
assert env["GATEWAY_HOOK_URL_TEMPLATE"] == "http://gateway.spoke-{slug}.svc.cluster.local:3737/hooks/email"
assert env["MAIL_INBOUND_MAX_BODY_BYTES"] == "26214400"
assert env["MAIL_INBOUND_MAX_FILE_BYTES"] == "12582912"
assert env["MAIL_INBOUND_MAX_FILES"] == "10"
assert env["MAIL_INBOUND_MAX_ATTACHMENT_BYTES"] == "10485760"
assert env["MAIL_INBOUND_ATTACHMENT_BUCKET_TEMPLATE"] == "example-project-{slug}-docs"
assert c["securityContext"]["readOnlyRootFilesystem"] is True
assert dep["spec"]["template"]["spec"]["automountServiceAccountToken"] is False
srcs = [v for v in dep["spec"]["template"]["spec"]["volumes"] if v["name"] == "tenants"][0]["projected"]["sources"]
names = sorted(s["secret"]["name"] for s in srcs)
assert names == ["mail-inbound-tenant-alpha", "mail-inbound-tenant-alpha-senders", "mail-inbound-tenant-beta", "mail-inbound-tenant-beta-senders"], names
assert all(s["secret"]["optional"] for s in srcs)
es = {d["metadata"]["name"]: d for d in by("ExternalSecret")}
assert es["mail-inbound-signing"]["spec"]["data"][0]["remoteRef"]["key"] == "platform--mail--MAILGUN_WEBHOOK_SIGNING_KEY"
t = es["mail-inbound-tenant-alpha"]["spec"]
assert t["data"][0]["remoteRef"]["key"] == "tenant--alpha--GATEWAY_HOOKS_TOKEN" and t["data"][0]["secretKey"] == "alpha__GATEWAY_HOOKS_TOKEN", t
assert t["target"]["deletionPolicy"] == "Delete"
assert es["mail-inbound-tenant-beta-senders"]["spec"]["data"][0]["remoteRef"]["key"] == "tenant--beta--MAIL_ALLOWED_SENDERS"
sa = [d for d in by("ServiceAccount") if d["metadata"]["name"] == "mail-inbound"][0]
assert sa["metadata"]["annotations"]["iam.gke.io/gcp-service-account"] == "mail-inbound@example-project.iam.gserviceaccount.com"
hr = [d for d in by("HTTPRoute") if d["metadata"]["name"] == "mail-inbound"][0]
assert hr["spec"]["hostnames"] == ["mail.axle.example.test"], hr["spec"]["hostnames"]
paths = sorted(m["path"]["value"] for m in hr["spec"]["rules"][0]["matches"])
assert paths == ["/healthz", "/inbound"], paths
np = [d for d in by("NetworkPolicy") if d["metadata"]["name"].endswith("-ingress-mail-inbound")][0]
assert np["spec"]["ingress"][0]["from"] == [{"ipBlock": {"cidr": "130.211.0.0/22"}}]
assert np["spec"]["ingress"][0]["ports"] == [{"port": 8080, "protocol": "TCP"}]
PY

# platformSecrets on an MCP server: ExternalSecret through the ClusterSecretStore + secretKeyRef env.
MIMG=registry.example.com/axle/mcp@sha256:0000000000000000000000000000000000000000000000000000000000000000
render --set mcp.servers.mail.enabled=true --set mcp.servers.mail.image=$MIMG \
  --set mcp.servers.mail.gsaEmail=mcp-mail@example-project.iam.gserviceaccount.com \
  --set 'mcp.servers.mail.tenants[0]=alpha' \
  --set 'mcp.servers.mail.platformSecrets[0].env=MAILGUN_API_KEY' --set 'mcp.servers.mail.platformSecrets[0].key=mail--MAILGUN_API_KEY' > "$out"
python3 - "$out" <<'PY' || fail "platformSecrets render"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
es = [d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "mcp-mail-platform"][0]
assert es["spec"]["secretStoreRef"] == {"kind": "ClusterSecretStore", "name": "axle-platform"}, es["spec"]["secretStoreRef"]
assert es["spec"]["data"] == [{"secretKey": "MAILGUN_API_KEY", "remoteRef": {"key": "platform--mail--MAILGUN_API_KEY"}}], es["spec"]["data"]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-mail"][0]
env = [e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"] if e["name"] == "MAILGUN_API_KEY"][0]
assert env["valueFrom"]["secretKeyRef"] == {"name": "mcp-mail-platform", "key": "MAILGUN_API_KEY"}, env
PY
assert_not_grep 'tenant--alpha--FROM' "$out" "per-tenant mail creds stay int-- prefixed"
! render --set mail.inbound.bogus=1 >/dev/null 2>&1 || fail "schema must reject unknown mail.inbound keys"
pass
