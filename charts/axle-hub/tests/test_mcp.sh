#!/usr/bin/env bash
# Governed gateway + MCP server packages: policy ConfigMap, per-server identity,
# credential scoping, and network isolation contracts.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
PUB=$'-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAqaff4WwR5q1uo+18+k7lm+huZVtWKcRog/m3KwNOG0I=\n-----END PUBLIC KEY-----'
IMG=registry.example.com/axle/mcp@sha256:0000000000000000000000000000000000000000000000000000000000000000
render \
  --set governedGateway.enabled=true \
  --set governedGateway.serviceAccount.gsaEmail=governed-gateway@example-project.iam.gserviceaccount.com \
  --set governedGateway.signing.enabled=true --set "governedGateway.signing.publicKey=$PUB" \
  --set 'governedGateway.tenants.example.policySet=default' \
  --set 'governedGateway.tenants.example.servers[0]=planka' --set 'governedGateway.tenants.example.servers[1]=outlook' \
  --set 'governedGateway.tenants.example.personas[0]=sophia-marketing' --set 'governedGateway.tenants.example.personas[1]=coding-agent' \
  --set mcp.servers.planka.enabled=true --set mcp.servers.planka.image=$IMG \
  --set mcp.servers.planka.gsaEmail=mcp-planka@example-project.iam.gserviceaccount.com \
  --set 'mcp.servers.planka.tenants[0]=example' \
  --set mcp.servers.outlook.enabled=true --set mcp.servers.outlook.image=$IMG \
  --set mcp.servers.outlook.gsaEmail=mcp-outlook@example-project.iam.gserviceaccount.com \
  --set 'mcp.servers.outlook.tenants[0]=example' \
  > "$out"

# Gateway objects.
assert_eq "$(count_kind Deployment < "$out")" 3 "gateway + two MCP Deployments"
assert_eq "$(count_kind SecretStore < "$out")" 2 "one per-server SecretStore each"
assert_eq "$(count_kind Service < "$out")" 3 "gateway + two MCP Services"
assert_grep 'iam.gke.io/gcp-service-account: "governed-gateway@example-project.iam.gserviceaccount.com"' "$out" "gateway WI annotation"
assert_grep 'iam.gke.io/gcp-service-account: "mcp-planka@example-project.iam.gserviceaccount.com"' "$out" "mcp-planka WI annotation"
assert_grep 'name: governed-gateway-tenant-tokens' "$out" "tokens Secret"
assert_grep 'key: "platform--governed-gateway--TENANT_TOKENS"' "$out" "tokens remoteRef"
assert_grep 'key: "platform--governed-gateway--signing-key"' "$out" "signing key remoteRef"
assert_grep 'SIGNING_KEY_FILE' "$out" "gateway signs"
assert_grep 'AXLE_TENANT_PUBLIC_KEY_FILE' "$out" "servers verify"

# mcp-planka egress to Planka :1337 (hub namespace and axle.dev/tenant namespaces). Same name as the
# fleet workaround so that copy can be removed once this chart is synced.
assert_grep '^  name: mcp-planka-egress-planka$' "$out" "mcp-planka egress policy name"
assert_grep 'app.kubernetes.io/name: mcp-planka' "$out" "policy selects mcp-planka"
assert_grep 'axle.dev/component: planka' "$out" "policy selects planka pods"
assert_grep 'key: axle.dev/tenant' "$out" "policy reaches tenant namespaces"
assert_grep 'port: 1337' "$out" "policy allows Planka port"

# Policy document: every manifest tool with a tier, destructive present, tenant mapping.
policy=$(awk '/policy.json: \|-/{getline; print; exit}' "$out")
python3 - "$policy" <<'PY'
import json, sys
p = json.loads(sys.argv[1])
assert set(p["servers"]) == {"planka", "outlook"}, p["servers"].keys()
assert p["servers"]["planka"]["upstream"] == "http://mcp-planka.platform.svc.cluster.local:8080"
assert p["servers"]["planka"]["tools"]["planka_delete_card"] == "destructive"
assert p["servers"]["planka"]["tools"]["planka_list_projects"] == "read"
assert p["servers"]["outlook"]["tools"]["outlook_cancel_event"] == "destructive"
assert all(t in {"read","write","destructive","financial","identity"} for s in p["servers"].values() for t in s["tools"].values())
assert p["policySets"]["default"]["tiers"]["destructive"]["decision"] == "require-approval"
assert p["policySets"]["default"]["tiers"]["exec"]["decision"] == "deny"
assert p["tenants"]["example"]["servers"] == ["planka", "outlook"]
assert p["tenants"]["example"]["personas"] == ["sophia-marketing", "coding-agent"], "persona roster reaches the gateway policy (plan C13)"
PY

# Credentials: server-first int--<server>--<slug>--<KEY> only, per listed tenant; never tenant--.
assert_grep 'key: "int--planka--example--API_KEY"' "$out" "planka credential"
assert_grep 'key: "int--planka--example--URL"' "$out" "planka optional URL override credential (hub boards)"
assert_grep 'secretKey: example__URL' "$out" "URL credential file name <slug>__URL"
assert_grep 'key: "int--outlook--example--CLIENT_SECRET"' "$out" "outlook credential"
assert_eq "$(grep -c 'key: "int--outlook--example--' "$out")" 3 "three outlook keys"
assert_not_grep 'tenant--' "$out" "rendered output"
# Per-persona keys (plan C13): one per persona of governedGateway.tenants.example.personas.
assert_grep 'key: "int--planka--example--SOPHIA_MARKETING_API_KEY"' "$out" "persona key from the gateway roster"
assert_grep 'secretKey: example__SOPHIA_MARKETING_API_KEY' "$out" "persona key file <slug>__<PERSONA>_API_KEY"
assert_grep 'key: "int--planka--example--CODING_AGENT_API_KEY"' "$out" "coding-agent key (Control API runner reports)"
assert_not_grep 'int--outlook--example--[A-Z_]*_API_KEY' "$out" "no persona keys for a server whose manifest has no personaKeys"
assert_grep 'serviceAccountRef:\s*$' "$out" "store auth"
assert_grep '^\s+name: mcp-outlook$' "$out" "outlook SecretStore serviceAccountRef"
# One ExternalSecret per (tenant, key), mounted as optional projected sources: a
# tenant whose secret is absent from Secret Manager must not block the pod.
assert_eq "$(count_kind ExternalSecret < "$out")" 17 "10 platform/gateway ExternalSecrets (incl. the keycloak identity-provider credentials) + planka 2 + 2 persona keys + outlook 3 tenant credentials"
assert_grep '^  name: mcp-outlook-cred-example-client-secret$' "$out" "per-key credential Secret name"
assert_grep 'secretKey: example__CLIENT_SECRET' "$out" "credential file name <slug>__<KEY>"
assert_eq "$(grep -c 'optional: true' "$out")" 7 "every tenant credential Secret is an optional projected source (planka 2 + 2 persona keys + outlook 3)"
assert_eq "$(grep -c 'argocd.argoproj.io/ignore-healthcheck: "true"' "$out")" 7 "every tenant credential ExternalSecret is excluded from Argo health (an absent tenant secret must not block the sync wave)"
# A tenant that has not provided the entry must leave the ExternalSecret Ready=True (SecretDeleted), not
# SecretSyncedError: deletionPolicy Delete makes ESO treat NotFound as "no data" for these optional Secrets.
assert_eq "$(grep -c 'deletionPolicy: Delete' "$out")" 7 "every tenant credential ExternalSecret uses deletionPolicy Delete (planka 2 + 2 persona keys + outlook 3)"
assert_eq "$(grep -c 'deletionPolicy: Retain' "$out")" 10 "the platform/gateway ExternalSecrets keep deletionPolicy Retain"
# Credential ExternalSecrets sync after everything else: no later wave may wait on their health.
assert_eq "$(grep -c 'argocd.argoproj.io/sync-wave: "5"' "$out")" 7 "tenant credential ExternalSecrets are in the last sync wave"
maxwave=$(grep -oE 'sync-wave: "-?[0-9]+"' "$out" | grep -oE -- '-?[0-9]+' | sort -n | tail -1)
assert_eq "$maxwave" 5 "no chart object syncs after the tenant credential ExternalSecrets"
assert_not_grep 'secretName: mcp-planka-tenant-creds' "$out" "rendered output (single all-or-nothing Secret is gone)"

# Pods: label contract, no token, read-only root, non-root, limits.
assert_eq "$(grep -c 'axle.dev/component: mcp-server' "$out")" 26 "mcp-server component label on every MCP object, selector and pod (9 per server + one ExternalSecret per tenant credential: planka 2 + 2 persona keys, outlook 3, plus the planka egress policy)"
assert_grep 'app.kubernetes.io/name: mcp-planka' "$out" "mcp-planka name label"
assert_eq "$(grep -c 'automountServiceAccountToken: false' "$out")" 8 "no token on any SA or pod (3 SA + 3 pods + realm bootstrap SA/llm-proxy SA)"
assert_eq "$(grep -c 'readOnlyRootFilesystem: true' "$out")" 4 "read-only root on gateway, two MCP pods and the realm bootstrap Job"
assert_not_grep 'MCP_ALLOW_NO_AUTH' "$out" "rendered output"
# No tenantPolicy in values: no policy ConfigMap, env or mount (servers keep their env behaviour).
assert_not_grep 'MCP_TENANT_POLICY_DIR' "$out" "rendered output without tenantPolicy"
assert_not_grep 'tenant-policy' "$out" "rendered output without tenantPolicy"

# Network: MCP ingress only from governed-gateway pods.
np=$(awk '/^kind: NetworkPolicy/,/^---/' "$out" | grep -A40 'axle-ingress-mcp-planka')
echo "$np" | grep -q 'app.kubernetes.io/name: governed-gateway' || fail "mcp-planka ingress must come from governed-gateway pods"
echo "$np" | grep -q 'namespaceSelector' && fail "mcp-planka ingress must not admit other namespaces"
echo "$np" | grep -q 'ipBlock' && fail "mcp-planka ingress must not admit CIDRs"

# A manifest tool without a tier fails the render; an unknown server fails the render.
tmp=$(mktemp -d); cp -R "${CHART_DIR}" "$tmp/chart"
printf '    - name: rogue_tool\n' >> "$tmp/chart/files/mcp/planka/tools.yaml"
# Valid values and the gateway on, so the render fails on the manifest and not on the schema.
# shellcheck disable=SC2069  # stderr is the helm message the caller greps; stdout is discarded
render_copy() { "${HELM}" template hub "$tmp/chart" --set gcp.projectId=example-project --set gcp.cluster.name=example-cluster \
  --set gcp.cluster.location=example-region --set domain=example.test "$@" 2>&1 >/dev/null || true; }
render_copy --set governedGateway.enabled=true --set mcp.servers.planka.enabled=true --set mcp.servers.planka.image=$IMG \
  | grep -q 'mcp server "planka" tool "rogue_tool" has no risk tier' || fail "untiered tool rendered"
! render --set governedGateway.enabled=true --set mcp.servers.ghost.enabled=true --set mcp.servers.ghost.image=$IMG >/dev/null 2>&1 || fail "server without manifest rendered"
rm -rf "$tmp"

# mcp-gdrive (plan C24): the manifest renders into the policy with read/write tiers only, the five
# per-tenant credential keys become optional projected ExternalSecrets, and the tenant sees the server.
render \
  --set governedGateway.enabled=true \
  --set 'governedGateway.tenants.example.policySet=default' \
  --set 'governedGateway.tenants.example.servers[0]=gdrive' \
  --set 'governedGateway.tenants.example.personas[0]=francisco-finance' \
  --set mcp.servers.gdrive.enabled=true --set mcp.servers.gdrive.image=$IMG \
  --set mcp.servers.gdrive.gsaEmail=mcp-gdrive@example-project.iam.gserviceaccount.com \
  --set 'mcp.servers.gdrive.tenants[0]=example' \
  --set 'mcp.servers.gdrive.env.GDRIVE_WRITES_ENABLED=true' \
  > "$out"
policy=$(awk '/policy.json: \|-/{getline; print; exit}' "$out")
python3 - "$policy" <<'PY'
import json, sys
p = json.loads(sys.argv[1])
g = p["servers"]["gdrive"]
assert g["upstream"] == "http://mcp-gdrive.platform.svc.cluster.local:8080"
reads = ("gdrive_status", "gdrive_list_folder", "gdrive_get_doc", "gdrive_download_file", "gdrive_search", "gdrive_get_file", "gdrive_sheet_read",
         "gdrive_list_revisions", "gdrive_list_permissions", "gdrive_list_comments", "gdrive_doc_outline", "gdrive_slides_read",
         "meet_list_conferences", "meet_list_transcripts", "meet_get_transcript")
writes = ("gdrive_create_doc", "gdrive_append_doc", "gdrive_create_folder", "gdrive_comment", "gdrive_sheet_create", "gdrive_sheet_write", "gdrive_sheet_append", "gdrive_sheet_add",
          "gdrive_sheet_update", "gdrive_trash", "gdrive_restore", "gdrive_rename", "gdrive_move", "gdrive_copy", "gdrive_upload_file", "gdrive_export",
          "gdrive_share", "gdrive_unshare", "gdrive_comment_reply", "gdrive_doc_replace_text", "gdrive_doc_section", "gdrive_doc_insert_image", "gdrive_doc_apply_brand", "gdrive_slides_create", "gdrive_slides_update", "gdrive_slides_insert_image")
assert set(g["tools"]) == set(reads + writes), g["tools"]
for t in reads: assert g["tools"][t] == "read", t
for t in writes: assert g["tools"][t] == "write", t
assert "destructive" not in g["tools"].values(), "mcp-gdrive has no destructive tool (delete is Drive Trash)"
assert g["effects"] == {"gdrive_share": {"principals": ["recipients"]}}, g.get("effects")
assert p["tenants"]["example"]["servers"] == ["gdrive"]
print("gdrive policy ok")
PY
for k in SERVICE_ACCOUNT_JSON DWD_GSA_EMAIL DWD_SUBJECT FOLDER_ALLOWLIST AUTH_PROFILE DEFAULT_SHARE_DOMAIN DEFAULT_SHARE_ROLE MEET_ORGANIZERS; do
  assert_grep "key: \"int--gdrive--example--$k\"" "$out" "gdrive credential $k"
  assert_grep "secretKey: example__$k" "$out" "gdrive credential file name <slug>__$k"
done
assert_eq "$(grep -c 'key: "int--gdrive--example--' "$out")" 8 "eight gdrive keys, all optional"
assert_grep 'iam.gke.io/gcp-service-account: "mcp-gdrive@example-project.iam.gserviceaccount.com"' "$out" "mcp-gdrive WI annotation"
assert_grep 'axle-ingress-mcp-gdrive' "$out" "mcp-gdrive ingress NetworkPolicy"
grep -A1 'name: GDRIVE_WRITES_ENABLED' "$out" | grep -q 'value: "true"' || fail "gdrive env reaches the Deployment"
assert_not_grep 'BEGIN [A-Z ]*PRIVATE KEY' "$out" "rendered output (credentials are ExternalSecret refs, never values)"

# Per-persona Planka keys (plan C13): the planka manifest declares spec.credentials.personaKeys, so
# every persona of the gateway allow-list governedGateway.tenants.<slug>.personas gets one optional
# credential int--planka--<slug>--<PERSONA>_API_KEY mounted as <slug>__<PERSONA>_API_KEY (the file
# mcp-planka's loadTenantCredsFromDir reads); servers without personaKeys (outlook) get none; a tenant
# without personas gets none; personaKeyAliases points one persona at another credential of the tenant.
render \
  --set governedGateway.enabled=true \
  --set 'governedGateway.tenants.hub.servers[0]=planka' \
  --set 'governedGateway.tenants.hub.personas[0]=main' --set 'governedGateway.tenants.hub.personas[1]=reviewer' \
  --set 'governedGateway.tenants.hub.personas[2]=ops-1720' \
  --set 'governedGateway.tenants.bare.servers[0]=planka' \
  --set mcp.servers.planka.enabled=true --set mcp.servers.planka.image=$IMG \
  --set 'mcp.servers.planka.tenants[0]=hub' --set 'mcp.servers.planka.tenants[1]=bare' --set 'mcp.servers.planka.tenants[2]=absent' \
  --set-json 'mcp.servers.planka.personaKeyAliases={"hub":{"main":"API_KEY"}}' \
  > "$out"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
es = {d["spec"]["data"][0]["secretKey"]: d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"].startswith("mcp-planka-cred-")}
remote = {k: d["spec"]["data"][0]["remoteRef"]["key"] for k, d in es.items()}
assert remote == {
    "hub__API_KEY": "int--planka--hub--API_KEY", "hub__URL": "int--planka--hub--URL",
    "hub__MAIN_API_KEY": "int--planka--hub--API_KEY",          # alias: Carlos keeps the tenant key
    "hub__REVIEWER_API_KEY": "int--planka--hub--REVIEWER_API_KEY",
    "hub__OPS_1720_API_KEY": "int--planka--hub--OPS_1720_API_KEY",
    "bare__API_KEY": "int--planka--bare--API_KEY", "bare__URL": "int--planka--bare--URL",
    "absent__API_KEY": "int--planka--absent--API_KEY", "absent__URL": "int--planka--absent--URL",
}, remote
assert es["hub__MAIN_API_KEY"]["metadata"]["name"] == "mcp-planka-cred-hub-main-api-key"
assert es["hub__MAIN_API_KEY"]["metadata"]["labels"]["axle.dev/tenant"] == "hub"
for d in es.values():
    assert d["spec"]["target"]["deletionPolicy"] == "Delete" and d["spec"]["secretStoreRef"] == {"kind": "SecretStore", "name": "mcp-planka"}
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-planka"][0]
vol = [v for v in dep["spec"]["template"]["spec"]["volumes"] if v["name"] == "tenant-creds"][0]
srcs = [s["secret"] for s in vol["projected"]["sources"]]
assert all(s["optional"] is True for s in srcs)
assert sorted(s["name"] for s in srcs) == sorted(d["metadata"]["name"] for d in es.values()), "every credential ExternalSecret is mounted, nothing else"
print("persona keys follow the gateway roster; alias reads the tenant key")
PY

# Per-admin Planka keys for Axle MCP authorship. Optional ExternalSecrets; absent until hubPlanka.admins is set.
render --set governedGateway.enabled=true \
  --set 'governedGateway.tenants.hub.servers[0]=planka' \
  --set mcp.servers.planka.enabled=true --set mcp.servers.planka.image=$IMG \
  --set 'mcp.servers.planka.tenants[0]=hub' \
  --set-json 'hubPlanka.admins=[{"email":"casey@example.test","subject":"sub-casey"}]' > "$out"
python3 - "$out" <<'PY' || fail "hub admin planka key"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
es = {d["spec"]["data"][0]["secretKey"]: d["spec"]["data"][0]["remoteRef"]["key"]
      for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"].startswith("mcp-planka-cred-hub-human-")}
assert es == {"hub__HUMAN_CASEY_D4CCFA84_API_KEY": "int--planka--hub--HUMAN_CASEY_D4CCFA84_API_KEY"}, es
print("hub admin key mounts as HUMAN_CASEY_D4CCFA84 and not the tenant key")
PY
render --set controlApi.enabled=true \
  --set "controlApi.image=registry.example.com/axle/control-api@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" \
  --set controlApi.db.host=10.0.0.1 \
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com \
  --set keycloak.hostname=auth.example.test \
  --set-json 'hubPlanka.admins=[{"email":"casey@example.test","subject":"sub-casey","plankaUserId":"9000000000000001021"}]' > "$out"
python3 - "$out" <<'PY' || fail "hub admin plankaUserId"
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
ca = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e.get("value") for e in ca["spec"]["template"]["spec"]["containers"][0]["env"]}
rows = json.loads(env["HUB_PLANKA_HUMAN_BINDINGS"])
assert rows == [{"email": "casey@example.test", "subject": "sub-casey", "plankaUserId": "9000000000000001021"}], rows
print("plankaUserId reaches HUB_PLANKA_HUMAN_BINDINGS as an exact string")
PY
! render --set-json 'hubPlanka.admins=[{"email":"casey@example.test","subject":"sub-casey","plankaUserId":9000000000000001021}]' >/dev/null 2>&1 \
  || fail "a numeric plankaUserId must not render"
! render --set mcp.servers.planka.enabled=true --set mcp.servers.planka.image=$IMG \
  --set 'mcp.servers.planka.tenants[0]=example' \
  --set-json 'hubPlanka.admins=[{"email":"casey@example.test","subject":"sub-casey"}]' >/dev/null 2>&1 \
  || fail "admins without hub in planka tenants must not render"
# Guards: an alias for a persona the gateway does not admit, or on a server without personaKeys.
! render --set governedGateway.enabled=true --set mcp.servers.planka.enabled=true --set mcp.servers.planka.image=$IMG \
  --set 'mcp.servers.planka.tenants[0]=hub' --set-json 'mcp.servers.planka.personaKeyAliases={"hub":{"main":"API_KEY"}}' >/dev/null 2>&1 \
  || fail "alias for a persona outside governedGateway.tenants.<slug>.personas rendered"
! render --set governedGateway.enabled=true --set 'governedGateway.tenants.example.personas[0]=main' \
  --set mcp.servers.outlook.enabled=true --set mcp.servers.outlook.image=$IMG \
  --set 'mcp.servers.outlook.tenants[0]=example' --set-json 'mcp.servers.outlook.personaKeyAliases={"example":{"main":"CLIENT_SECRET"}}' >/dev/null 2>&1 \
  || fail "personaKeyAliases on a server without manifest personaKeys rendered"
! render --set-json 'mcp.servers.planka.personaKeyAliases={"hub":{"main":"not-a-key"}}' >/dev/null 2>&1 || fail "schema accepted a bad alias key"

# Per-tenant server policy (mcp.servers.<name>.tenantPolicy): one <slug>.json per tenant in ConfigMap
# mcp-<name>-tenant-policy, mounted read-only at mcp.tenantPolicyMountPath and named by MCP_TENANT_POLICY_DIR,
# only on the server that has one. The outlook shape is validated by values.schema.json.
render \
  --set governedGateway.enabled=true \
  --set mcp.servers.planka.enabled=true --set mcp.servers.planka.image=$IMG --set 'mcp.servers.planka.tenants[0]=example' \
  --set mcp.servers.outlook.enabled=true --set mcp.servers.outlook.image=$IMG \
  --set 'mcp.servers.outlook.tenants[0]=example' --set 'mcp.servers.outlook.tenants[1]=other' \
  --set-json 'mcp.servers.outlook.tenantPolicy={"example":{"mailRead":true,"mailWrites":true,"calendarWrites":true,"sendAs":["assistant@example.test"],"allowedRecipientDomains":["example.test"],"mailReadMailboxes":["agent@example.test","intake@example.test"]},"other":{"calendarWrites":false,"mailDrafts":true,"draftMailboxes":["Agent@Example.Test"]}}' \
  > "$out"
python3 - "$out" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cms = {d["metadata"]["name"]: d for d in docs if d["kind"] == "ConfigMap"}
cm = cms["mcp-outlook-tenant-policy"]
assert cm["metadata"]["namespace"] == "platform" and cm["metadata"]["labels"]["axle.dev/mcp-server"] == "outlook"
assert sorted(cm["data"]) == ["example.json", "other.json"], cm["data"]
assert json.loads(cm["data"]["example.json"]) == {"mailRead": True, "mailWrites": True, "calendarWrites": True, "sendAs": ["assistant@example.test"], "allowedRecipientDomains": ["example.test"], "mailReadMailboxes": ["agent@example.test", "intake@example.test"]}
assert json.loads(cm["data"]["other.json"]) == {"calendarWrites": False, "mailDrafts": True, "draftMailboxes": ["Agent@Example.Test"]}
assert "mcp-planka-tenant-policy" not in cms, "only servers with a tenantPolicy get one"
deps = {d["metadata"]["name"]: d for d in docs if d["kind"] == "Deployment"}
def pod(name):
    return deps[name]["spec"]["template"]["spec"]
o = pod("mcp-outlook")
c = o["containers"][0]
env = {e["name"]: e.get("value") for e in c["env"]}
assert env["MCP_TENANT_POLICY_DIR"] == "/etc/mcp/tenant-policy", env
assert env["MCP_TENANT_CREDS_DIR"] == "/etc/mcp/tenants"
mounts = {m["name"]: m for m in c["volumeMounts"]}
assert mounts["tenant-policy"] == {"name": "tenant-policy", "mountPath": "/etc/mcp/tenant-policy", "readOnly": True}, mounts
assert "subPath" not in mounts["tenant-policy"], "no subPath: kubelet must be able to refresh the files"
vols = {v["name"]: v for v in o["volumes"]}
assert vols["tenant-policy"] == {"name": "tenant-policy", "configMap": {"name": "mcp-outlook-tenant-policy"}}, vols["tenant-policy"]
p = pod("mcp-planka")
assert "MCP_TENANT_POLICY_DIR" not in {e["name"] for e in p["containers"][0]["env"]}
assert "tenant-policy" not in {v["name"] for v in p["volumes"]}
print("outlook tenant policy ConfigMap, env and mount ok; planka untouched")
PY
# A policy for a tenant the server does not list, and outlook policy shapes the server would refuse, fail the render.
! render --set mcp.servers.outlook.enabled=true --set mcp.servers.outlook.image=$IMG --set 'mcp.servers.outlook.tenants[0]=example' \
  --set-json 'mcp.servers.outlook.tenantPolicy={"typo":{"mailWrites":true}}' >/dev/null 2>&1 || fail "tenantPolicy for a tenant outside mcp.servers.outlook.tenants rendered"
for bad in '{"example":{"blockedDomains":["x.test"]}}' '{"example":{"mailWrites":"true"}}' '{"example":{"mailDrafts":"true"}}' \
  '{"example":{"allowedRecipientDomains":["@example.test"]}}' '{"example":{"allowedRecipientDomains":["*.example.test"]}}' \
  '{"example":{"allowedRecipientDomains":[]}}' '{"example":{"sendAs":["Boss <boss@example.test>"]}}' '{"Bad_Slug":{"mailWrites":true}}' \
  '{"example":{"mailReadMailboxes":[]}}' '{"example":{"mailReadMailboxes":["Boss <boss@example.test>"]}}' '{"example":{"mailReadMailboxes":["not-an-email"]}}' \
  '{"example":{"allowedRecipientDomains":["example.123"]}}' '{"example":{"allowedRecipientDomains":["example.1a"]}}' \
  '{"example":{"sendAs":["a@example.123"]}}' "{\"example\":{\"sendAs\":[\"$(printf 'a%.0s' $(seq 65))@example.test\"]}}" \
  '{"example":{"draftMailboxes":"assistant@example.test"}}' '{"example":{"draftMailboxes":[]}}' \
  '{"example":{"draftMailboxes":["Boss <boss@example.test>"]}}' '{"example":{"draftMailboxes":["not-an-email"]}}' \
  '{"example":{"draftMailboxes":["assistant@*.example.test"]}}' '{"example":{"draftMailboxes":["00000000-0000-0000-0000-000000000001"]}}' \
  "{\"example\":{\"allowedRecipientDomains\":[\"$(printf 'abcdefghi.%.0s' $(seq 26))test\"]}}" \
  '{"example":{"allowExternalAttendees":"true"}}' '{"example":{"calendarMailboxes":[]}}' \
  '{"example":{"calendarMailboxes":["Boss <boss@example.test>"]}}' '{"example":{"calendarMailboxes":["not-an-email"]}}' \
  '{"example":{"personScope":"on"}}' '{"example":{"personScope":true}}'; do
  ! render --set mcp.servers.outlook.enabled=true --set mcp.servers.outlook.image=$IMG --set 'mcp.servers.outlook.tenants[0]=example' \
    --set-json "mcp.servers.outlook.tenantPolicy=$bad" >/dev/null 2>&1 || fail "schema accepted outlook tenantPolicy $bad"
done
# calendarMailboxes + allowExternalAttendees render into the same ConfigMap.
render --set mcp.servers.outlook.enabled=true --set mcp.servers.outlook.image=$IMG --set 'mcp.servers.outlook.tenants[0]=example' \
  --set-json 'mcp.servers.outlook.tenantPolicy={"example":{"calendarWrites":true,"allowExternalAttendees":false,"calendarMailboxes":["Owner@Example.Test"]}}' \
  > "$out" || fail "schema refused calendarMailboxes"
python3 - "$out" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = {d["metadata"]["name"]: d for d in docs if d["kind"] == "ConfigMap"}["mcp-outlook-tenant-policy"]
assert json.loads(cm["data"]["example.json"]) == {"calendarWrites": True, "allowExternalAttendees": False, "calendarMailboxes": ["Owner@Example.Test"]}, cm["data"]
print("outlook calendarMailboxes tenant policy renders")
PY
# personScope defaults off; enforce and the service/mailbox maps render.
render --set mcp.servers.outlook.enabled=true --set mcp.servers.outlook.image=$IMG --set 'mcp.servers.outlook.tenants[0]=example' \
  --set-json 'mcp.servers.outlook.tenantPolicy={"example":{"mailRead":true,"personScope":"enforce","personScopeServiceIdentities":["ingest"],"personMailboxes":{"alice@example.com":["intake@example.test"]}}}' \
  > "$out" || fail "schema refused outlook personScope"
python3 - "$out" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = {d["metadata"]["name"]: d for d in docs if d["kind"] == "ConfigMap"}["mcp-outlook-tenant-policy"]
assert json.loads(cm["data"]["example.json"]) == {"mailRead": True, "personScope": "enforce", "personScopeServiceIdentities": ["ingest"], "personMailboxes": {"alice@example.com": ["intake@example.test"]}}, cm["data"]
print("outlook personScope tenant policy renders")
PY
render --set mcp.servers.fireflies.enabled=true --set mcp.servers.fireflies.image=$IMG --set 'mcp.servers.fireflies.tenants[0]=example' \
  --set-json 'mcp.servers.fireflies.tenantPolicy={"example":{"personScope":"off","personScopeServiceIdentities":["ingest"]}}' \
  > "$out" || fail "schema refused fireflies personScope"
! render --set mcp.servers.fireflies.enabled=true --set mcp.servers.fireflies.image=$IMG --set 'mcp.servers.fireflies.tenants[0]=example' \
  --set-json 'mcp.servers.fireflies.tenantPolicy={"example":{"personScope":"on"}}' >/dev/null 2>&1 || fail "schema accepted fireflies personScope=on"
render --set mcp.servers.gdrive.enabled=true --set mcp.servers.gdrive.image=$IMG --set 'mcp.servers.gdrive.tenants[0]=example' \
  --set mcp.servers.gdrive.gsaEmail=mcp-gdrive@example-project.iam.gserviceaccount.com \
  --set-json 'mcp.servers.gdrive.tenantPolicy={"example":{"internalDomains":["example.test"],"personScope":"enforce","personScopeServiceIdentities":["ingest"]}}' \
  > "$out" || fail "schema refused gdrive personScope"
! render --set mcp.servers.gdrive.enabled=true --set mcp.servers.gdrive.image=$IMG --set 'mcp.servers.gdrive.tenants[0]=example' \
  --set mcp.servers.gdrive.gsaEmail=mcp-gdrive@example-project.iam.gserviceaccount.com \
  --set-json 'mcp.servers.gdrive.tenantPolicy={"example":{"personScope":"enforce","extra":true}}' >/dev/null 2>&1 || fail "schema accepted unknown gdrive tenantPolicy key"
# Shapes the server accepts render (schema and recipients.ts agree): multi-label hosts, a digit-led
# label below the top one, an xn-- TLD, a 64-character local part.
render --set mcp.servers.outlook.enabled=true --set mcp.servers.outlook.image=$IMG --set 'mcp.servers.outlook.tenants[0]=example' \
  --set-json "mcp.servers.outlook.tenantPolicy={\"example\":{\"sendAs\":[\"a.b+c@mail.example.test\",\"$(printf 'a%.0s' $(seq 64))@example.test\"],\"allowedRecipientDomains\":[\"sub.example.co.uk\",\"1example.test\",\"example.xn--p1ai\"]}}" \
  > "$out" || fail "schema refused an outlook tenantPolicy the server accepts"
# mcp-gmail: drafts + opt-in scoped mailSend policy (mailDrafts, draftMailboxes, mailDraftDeletes,
# allowedDraftRecipientDomains, mailSend); renders into mcp-gmail-tenant-policy, and shapes the server would refuse fail.
render --set mcp.servers.gmail.enabled=true --set mcp.servers.gmail.image=$IMG --set 'mcp.servers.gmail.tenants[0]=example' \
  --set-json 'mcp.servers.gmail.tenantPolicy={"example":{"mailDrafts":true,"mailDraftDeletes":true,"draftMailboxes":["owner@example.test"],"allowedDraftRecipientDomains":["example.test","sub.example.co.uk"],"mailSend":{"persona":"santiago-sales","mailbox":"owner@example.test","allowedRecipients":["alice@example.test","bob@example.test"]}}}' > "$out" \
  || fail "schema refused a gmail tenantPolicy the server accepts"
python3 - "$out" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = {d["metadata"]["name"]: d for d in docs if d["kind"] == "ConfigMap"}["mcp-gmail-tenant-policy"]
assert json.loads(cm["data"]["example.json"]) == {
    "mailDrafts": True,
    "mailDraftDeletes": True,
    "draftMailboxes": ["owner@example.test"],
    "allowedDraftRecipientDomains": ["example.test", "sub.example.co.uk"],
    "mailSend": {
        "persona": "santiago-sales",
        "mailbox": "owner@example.test",
        "allowedRecipients": ["alice@example.test", "bob@example.test"],
    },
}, cm["data"]
c = {d["metadata"]["name"]: d for d in docs if d["kind"] == "Deployment"}["mcp-gmail"]["spec"]["template"]["spec"]["containers"][0]
assert {e["name"]: e.get("value") for e in c["env"]}["MCP_TENANT_POLICY_DIR"] == "/etc/mcp/tenant-policy"
print("gmail tenant policy ConfigMap and env ok")
PY
for bad in '{"example":{"mailSend":true}}' '{"example":{"mailSend":{}}}' \
  '{"example":{"mailSend":{"persona":"sales","mailbox":"owner@example.test"}}}' \
  '{"example":{"mailSend":{"persona":"sales","mailbox":"owner@example.test","allowedRecipients":[]}}}' \
  '{"example":{"mailSend":{"persona":"sales","mailbox":"owner@example.test","allowedRecipients":["*@example.test"]}}}' \
  '{"example":{"mailSend":{"persona":"sales","mailbox":"owner@example.test","allowedRecipients":["example.test"]}}}' \
  '{"example":{"mailSend":{"persona":"sales","mailbox":"owner@example.test","allowedRecipients":["Alice <alice@example.test>"]}}}' \
  '{"example":{"mailSend":{"persona":"Sales","mailbox":"owner@example.test","allowedRecipients":["alice@example.test"]}}}' \
  '{"example":{"mailSend":{"persona":"sales","mailbox":"owner@example.test","allowedRecipients":["alice@example.test"],"extra":true}}}' \
  '{"example":{"mailDrafts":"true"}}' '{"example":{"mailDraftDeletes":"true"}}' \
  '{"example":{"draftMailboxes":["Boss <boss@example.test>"]}}' '{"example":{"draftMailboxes":[]}}' \
  '{"example":{"draftMailboxes":["no-at.example.test"]}}' '{"example":{"allowedDraftRecipientDomains":[]}}' \
  '{"example":{"allowedDraftRecipientDomains":["*.example.test"]}}' '{"example":{"allowedDraftRecipientDomains":["127.0.0.1"]}}'; do
  ! render --set mcp.servers.gmail.enabled=true --set mcp.servers.gmail.image=$IMG --set 'mcp.servers.gmail.tenants[0]=example' \
    --set-json "mcp.servers.gmail.tenantPolicy=$bad" >/dev/null 2>&1 || fail "schema accepted gmail tenantPolicy $bad"
done
# mcp-sharepoint: actor policy plus site provisioning and Excel workbook creation. siteCreate stays off unless set true, and a
# communication or sts template requires sharePointHost. Shapes the server would refuse fail the render.
render --set mcp.servers.sharepoint.enabled=true --set mcp.servers.sharepoint.image=$IMG --set 'mcp.servers.sharepoint.tenants[0]=example' \
  --set-json 'mcp.servers.sharepoint.tenantPolicy={"example":{"actorAcl":false,"internalDomains":["example.test"],"siteCreate":true,"siteNamePrefix":"ec","siteTemplates":["group","communication","team"],"siteOwners":["owner@example.test","aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"],"siteMembers":["member@example.test"],"sharePointHost":"contoso.sharepoint.com","excelCreate":true,"excelLibraries":["contoso.sharepoint.com:/sites/Corporate/Shared Documents","b!LibDrive1"]}}' \
  > "$out" || fail "schema refused a sharepoint tenantPolicy the server accepts"
python3 - "$out" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = {d["metadata"]["name"]: d for d in docs if d["kind"] == "ConfigMap"}["mcp-sharepoint-tenant-policy"]
policy = json.loads(cm["data"]["example.json"])
assert policy["siteCreate"] is True and policy["siteNamePrefix"] == "ec"
assert policy["siteTemplates"] == ["group", "communication", "team"]
assert policy["sharePointHost"] == "contoso.sharepoint.com"
assert policy["siteOwners"][0] == "owner@example.test"
c = {d["metadata"]["name"]: d for d in docs if d["kind"] == "Deployment"}["mcp-sharepoint"]["spec"]["template"]["spec"]["containers"][0]
assert {e["name"]: e.get("value") for e in c["env"]}["MCP_TENANT_POLICY_DIR"] == "/etc/mcp/tenant-policy"
assert policy["excelCreate"] is True and "Shared Documents" in cm["data"]["example.json"]
print("sharepoint tenant policy ConfigMap and env ok")
PY
# An existing actor-only policy (no siteCreate) still renders: site creation stays off.
render --set mcp.servers.sharepoint.enabled=true --set mcp.servers.sharepoint.image=$IMG --set 'mcp.servers.sharepoint.tenants[0]=example' \
  --set-json 'mcp.servers.sharepoint.tenantPolicy={"example":{"internalDomains":["Example.TEST"]}}' > "$out" \
  || fail "schema refused a sharepoint actor policy without siteCreate"
for bad in \
  '{"example":{"excelCreate":"true"}}' '{"example":{"excelLibraries":[]}}' \
  '{"example":{"excelCreate":true,"excelLibraries":["contoso.sharepoint.com:/sites/Corporate"]}}' \
  '{"example":{"excelCreate":true,"excelLibraries":["contoso.sharepoint.com"]}}' \
  '{"example":{"siteDelete":true}}' \
  '{"example":{"siteCreate":"true"}}' \
  '{"example":{"siteCreate":true,"siteNamePrefix":"tenant-d-matter","siteOwners":["owner@example.test"]}}' \
  '{"example":{"siteCreate":true,"siteNamePrefix":"ec","siteOwners":[]}}' \
  '{"example":{"siteCreate":true,"siteNamePrefix":"ec","siteOwners":["Boss <owner@example.test>"]}}' \
  '{"example":{"siteCreate":true,"siteNamePrefix":"ec","siteOwners":["owner@example.test"],"siteTemplates":["wiki"]}}' \
  '{"example":{"siteCreate":true,"siteNamePrefix":"ec","siteOwners":["owner@example.test"],"siteTemplates":["communication"]}}' \
  '{"example":{"siteCreate":true,"siteNamePrefix":"ec","siteOwners":["owner@example.test"],"sharePointHost":"https://contoso.sharepoint.com/sites/a"}}' \
  '{"example":{"openSites":["contoso.sharepoint.com/sites/firm"]}}'; do
  ! render --set mcp.servers.sharepoint.enabled=true --set mcp.servers.sharepoint.image=$IMG --set 'mcp.servers.sharepoint.tenants[0]=example' \
    --set-json "mcp.servers.sharepoint.tenantPolicy=$bad" >/dev/null 2>&1 || fail "schema accepted sharepoint tenantPolicy $bad"
done
# Other servers take a free-form object per tenant (their own keys).
render --set mcp.servers.planka.enabled=true --set mcp.servers.planka.image=$IMG --set 'mcp.servers.planka.tenants[0]=example' \
  --set-json 'mcp.servers.planka.tenantPolicy={"example":{"anything":1}}' > "$out"
assert_grep 'example.json: .*anything' "$out" "generic tenantPolicy renders for another server"
# Argument guards (D7): manifest `effects` reach servers.<name>.effects; policy-set guards, tenant
# orgDomains and guardExceptions pass through as written; a server without effects, a set without
# guards and a tenant without domains render exactly as before.
vals=$(mktemp)
cat > "$vals" <<YAML
governedGateway:
  enabled: true
  policySets:
    internal:
      defaultDecision: deny
      guards:
        mode: shadow
        rules:
          - id: internal-recipients
            type: recipients-in-tenant-domains
            message: Internal email only.
          - id: internal-principals
            type: principals-in-tenant-domains
            mode: enforce
          - id: internal-sender
            type: sender-in-tenant-domains
          - id: no-anonymous-links
            type: sharing-scope-not-anonymous
  tenants:
    firm:
      policySet: internal
      servers: [outlook, ms-teams, sharepoint, mail, planka]
      orgDomains: [example.com, mail.example.com]
      guardExceptions:
        - guard: internal-recipients
          allowDomains: [client.example]
          until: 2026-10-03T00:00:00Z
          reason: closing documents for matter 12
          ticket: HUB-12
    other:
      servers: [outlook, planka]
mcp:
  servers:
    outlook: {enabled: true, image: "$IMG", tenants: [firm, other]}
    ms-teams: {enabled: true, image: "$IMG", tenants: [firm]}
    sharepoint: {enabled: true, image: "$IMG", tenants: [firm]}
    mail: {enabled: true, image: "$IMG"}
    planka: {enabled: true, image: "$IMG", tenants: [firm, other]}
YAML
render -f "$vals" > "$out"
policy=$(awk '/policy.json: \|-/{getline; print; exit}' "$out")
python3 - "$policy" <<'PY'
import json, sys
p = json.loads(sys.argv[1])
s = p["servers"]
assert s["outlook"]["effects"] == {
    "outlook_send_mail": {"recipients": ["to", "cc", "bcc"], "from": "from"},
    "outlook_create_event": {"recipients": ["attendees"]},
    "outlook_update_event": {"recipients": ["attendees"]},
}, s["outlook"]["effects"]
assert s["mail"]["effects"] == {"mail_send": {"recipients": ["to", "cc"]}, "mail_send_reply": {"recipients": ["to", "cc"]}}
assert s["ms-teams"]["effects"] == {
    "teams_add_channel_member": {"principals": ["user"]},
    "teams_add_member": {"principals": ["user"]},
    "teams_create_team": {"principals": ["owners"]},
    "teams_create_channel": {"principals": ["members"]},
}, s["ms-teams"]["effects"]
assert s["sharepoint"]["effects"] == {"sharepoint_create_link": {"sharingScope": "scope"}, "sharepoint_create_site": {"principals": ["owner", "owners", "members"]}, "sharepoint_share_internal": {"principals": ["recipients"]}}
assert "effects" not in s["planka"], "a manifest without effects renders no effects key"
for name, srv in s.items():
    assert set(srv["effects"]) <= set(srv["tools"]) if "effects" in srv else True, f"{name}: effects only for tiered tools"
g = p["policySets"]["internal"]["guards"]
assert g["mode"] == "shadow" and [r["id"] for r in g["rules"]] == ["internal-recipients", "internal-principals", "internal-sender", "no-anonymous-links"]
assert g["rules"][0]["message"] == "Internal email only." and g["rules"][1]["mode"] == "enforce"
assert "guards" not in p["policySets"]["default"], "the chart default set carries no guards"
firm = p["tenants"]["firm"]
assert firm["orgDomains"] == ["example.com", "mail.example.com"]
assert firm["guardExceptions"] == [{"guard": "internal-recipients", "allowDomains": ["client.example"], "until": "2026-10-03T00:00:00Z", "reason": "closing documents for matter 12", "ticket": "HUB-12"}], firm["guardExceptions"]
assert "orgDomains" not in p["tenants"]["other"] and "guardExceptions" not in p["tenants"]["other"]
print("argument guard inputs reach the gateway policy")
PY
# Cross-checks: an exception for a guard the set does not have or lasting more than 30 days, repeated
# guard ids, and the schema shapes the gateway would refuse. Domain guards without orgDomains render
# (the gateway refuses that tenant's addresses; one tenant's gap must not fail the hub render).
# `variant` writes a copy of the values with keys removed (helm keeps `--set k=null` as an explicit
# null for non-default keys).
guard_render() { render -f "$vals" "$@" >/dev/null 2>&1; }
# shellcheck disable=SC2069  # stderr is the helm message the caller greps; stdout is discarded
guard_err() { render -f "$@" 2>&1 >/dev/null || true; }
variant() {
  local f; f=$(mktemp)
  python3 - "$vals" "$f" "$1" <<'PY'
import datetime, sys, yaml
def iso(o):
    if isinstance(o, dict): return {k: iso(x) for k, x in o.items()}
    if isinstance(o, list): return [iso(x) for x in o]
    return o.strftime("%Y-%m-%dT%H:%M:%SZ") if isinstance(o, datetime.datetime) else o
v = iso(yaml.safe_load(open(sys.argv[1])))
exec(sys.argv[3])
yaml.safe_dump(v, open(sys.argv[2], "w"))
PY
  echo "$f"
}
gw='v["governedGateway"]'
nodomains=$(variant "del ${gw}['tenants']['firm']['orgDomains']")
render -f "$nodomains" > "$out" || fail "domain guards without orgDomains must render (the gateway fails closed for that tenant)"
awk '/policy.json: \|-/{getline; print; exit}' "$out" | python3 -c 'import json, sys; t = json.load(sys.stdin)["tenants"]["firm"]; assert "orgDomains" not in t and t["policySet"] == "internal", t' \
  || fail "tenant without orgDomains not rendered as written"
guard_err "$vals" --set 'governedGateway.tenants.firm.guardExceptions[0].until=2099-01-01T00:00:00Z' \
  | grep -q 'guard "internal-recipients" until 2099-01-01T00:00:00Z is more than 30 days away' || fail "a guard exception for more than 30 days rendered"
guard_err "$vals" --set "governedGateway.tenants.firm.guardExceptions[0].until=$(date -u -d '+31 days' +%Y-%m-%dT%H:%M:%S+00:00)" \
  | grep -q 'is more than 30 days away' || fail "a guard exception 31 days ahead (with an offset) rendered"
guard_render --set "governedGateway.tenants.firm.guardExceptions[0].until=$(date -u -d '+29 days' +%Y-%m-%dT%H:%M:%SZ)" || fail "a guard exception 29 days ahead must render"
guard_render --set 'governedGateway.tenants.firm.guardExceptions[0].until=2020-01-01T00:00:00Z' || fail "an ended guard exception must render (the gateway ignores it)"
guard_err "$vals" --set 'governedGateway.tenants.firm.guardExceptions[0].guard=no-such-guard' | grep -q 'guard "no-such-guard" is not a rule of policy set "internal"' \
  || fail "exception for an unknown guard rendered"
guard_err "$vals" --set 'governedGateway.policySets.internal.guards.rules[1].id=internal-recipients' | grep -q 'guard id "internal-recipients" is repeated' \
  || fail "repeated guard id rendered"
unguarded=$(variant "del ${gw}['policySets']['internal']['guards']; del ${gw}['tenants']['firm']['orgDomains']; del ${gw}['tenants']['firm']['guardExceptions']")
render -f "$unguarded" >/dev/null 2>&1 || fail "a set without guards needs no orgDomains"
scopeonly=$(variant "${gw}['policySets']['internal']['guards']['rules'] = [{'id': 'internal-recipients', 'type': 'sharing-scope-not-anonymous'}]; del ${gw}['tenants']['firm']['orgDomains']")
render -f "$scopeonly" >/dev/null 2>&1 || fail "a set with only the sharing-scope guard needs no orgDomains"
rm -f "$nodomains" "$unguarded" "$scopeonly"
for bad in \
  'governedGateway.policySets.internal.guards.mode=log' \
  'governedGateway.policySets.internal.guards.rules[0].type=recipients-anywhere' \
  'governedGateway.policySets.internal.guards.rules[0].id=Bad_Id' \
  'governedGateway.policySets.internal.guards.rules[0].action=deny' \
  'governedGateway.tenants.firm.orgDomains[0]=Example.COM' \
  'governedGateway.tenants.firm.orgDomains[0]=ann@example.com' \
  'governedGateway.tenants.firm.orgDomains[0]=*.example.com' \
  'governedGateway.tenants.firm.guardExceptions[0].until=next week' \
  'governedGateway.tenants.firm.guardExceptions[0].until=2026-10-03' \
  'governedGateway.tenants.firm.guardExceptions[0].until=2026-10-03T00:00Z' \
  'governedGateway.tenants.firm.guardExceptions[0].reason=' \
  'governedGateway.tenants.firm.guardExceptions[0].ticket=two words' \
  'governedGateway.tenants.firm.guardExceptions[0].allowDomains=null' \
  ; do
  ! guard_render --set "$bad" || fail "schema accepted $bad"
done
! guard_render --set 'governedGateway.policySets.internal.guards.mode=null' || fail "schema accepted guards without a mode"
# Manifest effects must be the shape the gateway reads (tmp chart copy).
for effect in 'audience: [to]|unknown effect "audience"' 'recipients: ["to x"]|effect "recipients" names a bad argument to x' 'recipients: {to: x}|effect "recipients" must name one argument or a list'; do
  tmp=$(mktemp -d); cp -R "${CHART_DIR}" "$tmp/chart"
  python3 - "$tmp/chart/files/mcp/outlook/tools.yaml" "        ${effect%%|*}" <<'PY'
import sys
p, line = sys.argv[1], sys.argv[2]
s = open(p).read()
anchor = "      effects:\n        recipients: [attendees]\n"
assert anchor in s
open(p, "w").write(s.replace(anchor, "      effects:\n" + line + "\n", 1))
PY
  render_copy -f "$vals" | grep -qF "mcp server \"outlook\" tool \"outlook_create_event\": ${effect#*|}" || fail "manifest effect '${effect%%|*}' rendered"
  rm -rf "$tmp"
done
rm -f "$vals"

# Off switch and schema guards.
render > "$out"
assert_eq "$(count_kind Deployment < "$out")" 0 "gateway off by default renders no Deployment"
render --set governedGateway.enabled=true > "$out"
assert_eq "$(count_kind Deployment < "$out")" 1 "gateway on with no servers renders only the gateway"
! render --set 'governedGateway.tenants.Bad_Slug.policySet=default' >/dev/null 2>&1 || fail "schema accepted a bad tenant slug"
! render --set 'governedGateway.tenants.example.personas[0]=Bad Persona' >/dev/null 2>&1 || fail "schema accepted a bad persona id"
! render --set mcp.servers.planka.enabled=true --set mcp.servers.planka.image=registry.example.com/x:latest >/dev/null 2>&1 || fail "schema accepted a tag image"
# Gateway signing key from the platform store (#1210, the Azure hubs): signing on, the public half synced by an
# ExternalSecret from platform--governed-gateway--PUBLIC_KEY, mounted into every MCP server; no ConfigMap.
azure=(--set cloud.provider=azure --set cloud.azure.platformVaultUrl=https://kv-ax1-platform.vault.azure.net
  --set cloud.azure.tenantId=00000000-0000-0000-0000-000000000000 --set cloud.azure.keyVaultPrefix=ax1
  --set cloud.azure.externalSecretsClientId=22222222-2222-2222-2222-222222222222
  --set cloud.azure.clientIds.llmProxy=44444444-4444-4444-4444-444444444444
  --set cloud.azure.clientIds.governedGateway=55555555-5555-5555-5555-555555555555)
signed=(--set governedGateway.enabled=true --set governedGateway.signing.enabled=true
  --set 'governedGateway.tenants.example.policySet=default' --set 'governedGateway.tenants.example.servers[0]=planka'
  --set 'governedGateway.tenants.example.servers[1]=outlook'
  --set mcp.servers.planka.enabled=true --set mcp.servers.planka.image="$IMG" --set 'mcp.servers.planka.tenants[0]=example'
  --set mcp.servers.outlook.enabled=true --set mcp.servers.outlook.image="$IMG" --set 'mcp.servers.outlook.tenants[0]=example')
render "${azure[@]}" "${signed[@]}" --set governedGateway.signing.publicKeyFromStore=true > "$out"
python3 - "$out" <<'PY2'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
es = next(d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "governed-gateway-public-key")
assert es["metadata"]["namespace"] == "platform", es["metadata"]
assert es["spec"]["secretStoreRef"] == {"kind": "ClusterSecretStore", "name": "axle-platform"}, es["spec"]
assert es["spec"]["data"] == [{"secretKey": "public.pem", "remoteRef": {"key": "platform--governed-gateway--PUBLIC-KEY"}}], es["spec"]["data"]
assert not [d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "governed-gateway-public-key"]
gw = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "governed-gateway")
assert any(e["name"] == "SIGNING_KEY_FILE" for e in gw["spec"]["template"]["spec"]["containers"][0]["env"])
for name in ("mcp-planka", "mcp-outlook"):
    dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == name)
    spec = dep["spec"]["template"]["spec"]
    c = spec["containers"][0]
    env = {e["name"]: e.get("value") for e in c["env"]}
    assert env.get("AXLE_TENANT_PUBLIC_KEY_FILE") == "/etc/mcp/gateway/public.pem", (name, env)
    assert {"name": "gateway-public-key", "mountPath": "/etc/mcp/gateway", "readOnly": True} in c["volumeMounts"], name
    vol = next(v for v in spec["volumes"] if v["name"] == "gateway-public-key")
    assert vol == {"name": "gateway-public-key", "secret": {"secretName": "governed-gateway-public-key",
                   "items": [{"key": "public.pem", "path": "public.pem"}]}}, vol
print("signing key from the store: ExternalSecret, every MCP server verifies")
PY2
render "${signed[@]}" --set governedGateway.signing.publicKeyFromStore=true > "$out"
assert_grep 'key: "platform--governed-gateway--PUBLIC_KEY"' "$out" "gcp remoteRef keeps the logical name"
# Signing without a public key would leave every server trusting unsigned headers: refused. Both sources: refused.
err=$(mktemp)
if render "${signed[@]}" > "$out" 2> "$err"; then fail "signing.enabled without a public key must fail"; fi
assert_grep 'trusting unsigned tenant headers' "$err" "no-public-key message"
if render "${signed[@]}" --set governedGateway.signing.publicKeyFromStore=true --set "governedGateway.signing.publicKey=$PUB" > "$out" 2> "$err"; then
  fail "publicKey and publicKeyFromStore together must fail"
fi
assert_grep 'not both' "$err" "both-sources message"
render "${azure[@]}" --set governedGateway.enabled=true --set mcp.servers.planka.enabled=true --set mcp.servers.planka.image=$IMG \
  --set 'mcp.servers.planka.tenants[0]=example' > "$out"
assert_not_grep 'AXLE_TENANT_PUBLIC_KEY_FILE' "$out" "signing off: nothing to verify"
assert_not_grep 'governed-gateway-public-key' "$out" "signing off: no public key object"
# Runtime specialist identity passthrough (PRD website-module P10, D12): per tenant, boolean, off unless set.
render --set governedGateway.enabled=true --set governedGateway.serviceAccount.gsaEmail=g@example-project.iam.gserviceaccount.com \
  --set governedGateway.tenants.example.policySet=default --set governedGateway.tenants.example.actorPassthrough=true > "$out"
assert_grep '"example":\{"actorPassthrough":true' "$out" "actorPassthrough reaches the gateway policy"
render --set governedGateway.enabled=true --set governedGateway.serviceAccount.gsaEmail=g@example-project.iam.gserviceaccount.com \
  --set governedGateway.tenants.example.policySet=default > "$out"
assert_not_grep 'actorPassthrough' "$out" "absent unless a tenant sets it (gateway default off)"
if render --set governedGateway.tenants.example.actorPassthrough=yes > "$out" 2> "$err"; then fail "actorPassthrough must be a boolean"; fi
# Specialist Cohort Engine (F10, SC07): specialistEnforcement defaults false globally and per tenant.
render --set governedGateway.enabled=true --set governedGateway.serviceAccount.gsaEmail=g@example-project.iam.gserviceaccount.com \
  --set governedGateway.tenants.example.policySet=default > "$out"
assert_grep 'name: SPECIALIST_ENFORCEMENT_ENABLED' "$out" "SPECIALIST_ENFORCEMENT_ENABLED rendered"
assert_grep 'value: "false"' "$out" "specialistEnforcement defaults false"
assert_not_grep 'specialistEnforcement' "$out" "per-tenant specialistEnforcement absent unless set"
render --set governedGateway.enabled=true --set governedGateway.serviceAccount.gsaEmail=g@example-project.iam.gserviceaccount.com \
  --set governedGateway.specialistEnforcement.enabled=true \
  --set governedGateway.tenants.example.policySet=default --set governedGateway.tenants.example.specialistEnforcement=true > "$out"
assert_grep 'name: SPECIALIST_ENFORCEMENT_ENABLED' "$out" "SPECIALIST_ENFORCEMENT_ENABLED rendered when true"
assert_grep '"specialistEnforcement":true' "$out" "per-tenant specialistEnforcement reaches gateway policy"
if render --set governedGateway.tenants.example.specialistEnforcement=yes > "$out" 2> "$err"; then fail "specialistEnforcement must be a boolean"; fi
# No public default image for mcp.servers.akaunting: enabling it without an image fails and names the value.
render > /dev/null || fail "default render must pass with an empty disabled server image"
if render --set mcp.servers.akaunting.enabled=true --set 'mcp.servers.akaunting.tenants[0]=example' > "$out" 2> "$err"; then fail "enabled akaunting server rendered without an image"; fi
grep -q "mcp.servers.akaunting.image is required" "$err" || fail "missing image error should name mcp.servers.akaunting.image"
# No public default image for mcp.servers.akaunting: enabling it without an image fails and names the value.
if render --set mcp.servers.akaunting.enabled=true --set 'mcp.servers.akaunting.tenants[0]=example' > "$out" 2> "$err"; then fail "enabled akaunting server rendered without an image"; fi
grep -q "mcp.servers.akaunting.image is required" "$err" || fail "missing image error should name mcp.servers.akaunting.image"
pass
